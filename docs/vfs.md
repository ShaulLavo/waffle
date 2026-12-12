# Filesystem storage

One VFS kernel worker owns every filesystem in a runtime. It runs the engine, the mounted
drivers and the storage handles. The page and guest workers never touch storage directly; they
send requests to that worker.

## Choose a root

`createRuntime({ filesystem })` takes these options:

| Option          | Values                                            | Default              |
| --------------- | ------------------------------------------------- | -------------------- |
| `storage`       | `"memory"`, `"indexeddb"`, `"opfs"` or `"auto"`   | `"memory"`           |
| `name`          | Workspace name for a persistent root              | `"waffle-workspace"` |
| `onBusy`        | `"error"` or `"wait"`                             | `"error"`            |
| `machineId`     | 32 lowercase hex characters for `/etc/machine-id` | See below            |
| `onStateChange` | Called with `{ status, error?, lockGrantedAt? }`  | None                 |

`"memory"` mounts a tmpfs root that disappears with the runtime. `"indexeddb"` and `"opfs"` mount
a diskfs root, which stores file data in extents in the database `waffle-diskfs-<name>` or in an
OPFS directory named after the workspace. `"auto"` picks OPFS when
`navigator.storage.getDirectory` exists, then IndexedDB, then memory.

Persistent workspace IDs can be up to 1,024 UTF-8 bytes. This applies to the root's
`filesystem.name` and to `workspace` on a diskfs mount. Waffle rejects longer IDs with
`ENAMETOOLONG` before opening storage. The limit keeps each mount row small enough for a
worker reply even when its path is at the filesystem limit. The catalog issues UUIDs as
workspace IDs and stores display names separately.

Every runtime also mounts tmpfs at `/run`, procfs at `/proc` and devfs at `/dev`. All tmpfs mounts
in one runtime, including a memory root, share a 512 MiB budget. A write past it fails with
`ENOSPC`.

Every devfs device, such as `/dev/null`, `/dev/zero`, `/dev/urandom` and the terminals, is a
character device, as on Linux: `stat`, `fstat` and the directory entry report Preview 1 filetype 2
(`CHARACTER_DEVICE`), which libc reports as `S_IFCHR` and `DT_CHR`.
Device nodes have the page's mount time as their timestamps, which the terminal tables share. That
is a file time, not the kernel's boot: `/proc` counts boot from the filesystem kernel's own clock.

With `createMountPoint: true`, disk mounts check the path and workspace before creating missing
directories. Once created, those directories remain if opening or attaching the disk fails, as
they would after `mkdir -p` followed by a failed mount.

OPFS work runs in a second worker, the OPFS I/O worker, so synchronous access handles never block
the kernel worker's turn.

## Rooted filesystems

`runtime.filesystem.root(path, options)` returns a `RootedFilesystem` confined to one directory
of one mount. `..` stops at the root, and a path that would cross into another mount fails with
`EXDEV`. Symlinks are followed inside the root by default. Two options tighten that:

| Option             | Effect                                                                                                               |
| ------------------ | -------------------------------------------------------------------------------------------------------------------- |
| `absoluteSymlinks` | `"reject"` refuses a link whose target is absolute with `EACCES`. The default `"in-root"` resolves it from the root. |
| `symlinks`         | `"reject"` refuses to traverse any link, anywhere in a path, with `ELOOP`, like Linux `RESOLVE_NO_SYMLINKS`.         |

Under `symlinks: "reject"`, calls that act on a final link itself still work: `stat` with
`follow: false`, `readlink`, `rename` and `unlink`.

`unlink(path, { recursive: true })` removes a file, a link or a whole directory tree, like
`rm -rf`, but it never follows a link. A link inside the tree is removed and its target is left
alone, and a link earlier in `path` fails with `ELOOP`. It returns `false` when nothing is there,
including when a parent is missing, and fails with `EBUSY`, before removing anything, when a mount
sits anywhere inside the tree. It needs no free space, so it can empty a full tmpfs. Like `rm -rf`,
it removes an empty directory the caller cannot read, as `rmdir` would. Another error, such as
`EACCES` on a nonempty directory the caller cannot read, stops it partway and leaves what it had
not reached yet.

## Replacing a file

`rename` over an existing file replaces it atomically on every root, as POSIX `rename(2)` does. A
concurrent `stat`, `open`, `readFile` or `readlink` of the destination sees the old file or the new
one, never `ENOENT`. `replaceSymlink` and file stage commits replace their destination the same
way. A file descriptor open on the replaced file keeps reading it until it closes, and its storage
is freed after that.

## Workspace leases

Only one runtime at a time may own a persistent workspace. For both IndexedDB and OPFS, the kernel
worker takes an exclusive Web Lock on the workspace before mounting it. With `onBusy: "error"`, a
held lock fails startup with `VfsError` code `WORKSPACE_BUSY`. With `onBusy: "wait"`, startup waits
until the owner releases it.

A mount checks the workspace catalog before it asks for the lock, and checks it again once it
holds the lock. A workspace ID the catalog never issued, or one whose removal has already been
recorded, fails with `ENOENT` straight away under either `onBusy` setting, even while a queued
removal still holds the lock. A named root outside the catalog is still formatted on first open. A removal that lands while the mount waits for the lock is caught
by the second check, so the mount never opens a removed workspace.

If the OPFS I/O worker fails to answer a close request within the 1.5-second takeover grace
period, the kernel retires that volume’s worker, fails its pending I/O, and releases its workspace
lock. When the page owns that worker, the lock stays held until the page confirms it stopped the
worker, so the next owner never opens the volume while the old worker still holds its handles.
The volume's share of the runtime OPFS handle budget stays reserved until the same point.

After a lock handoff, an OPFS successor retries opening the metadata handle for up to three
seconds while the previous worker shuts down. It must acquire that handle before it can use
the volume. Initial extent opens have a separate one-second retry window.

There is no multi-tab sharing of one workspace. To move a workspace to a new owner, the old owner
disposes its runtime first, or a coordinating owner asks it to let go through
`requestTakeover` (see [Storage ownership](storage.md)).

## Formats

Diskfs writes the `waffle-diskfs-v1` format. Waffle does not read or migrate workspaces written by
the filesystem that came before it. Opening one fails with `VfsError` code `UNSUPPORTED_FORMAT`,
and the old data is left in place. Delete it, or open a different workspace name.

## Durability

Writes return once the kernel worker has applied them. `await runtime.filesystem.flush()` syncs
the root to storage. `writeFileDurable(path, data)` writes the file and syncs before it returns a
`DurableWriteReceipt`, and throws `DurableWriteError` if either step fails. A memory root has
nothing to sync.

## How guests reach the kernel

Each guest process or thread gets its own lane: one fixed 69,632-byte `SharedArrayBuffer`, 4 KiB of
control words plus a 64 KiB payload area. The guest writes a request, rings the kernel worker's
doorbell and waits with `Atomics.wait` until the reply lands. Larger reads and writes move in
64 KiB frames. Lanes never grow, so a lane costs the same on Safari as anywhere else. See
[Shared-memory reservations](shared-memory.md).

The page's own calls, such as `runtime.filesystem.writeFile`, go to the same worker as
asynchronous messages.

All lanes of a process share its descriptor numbers, but a pipe end lives in the Worker that
created it, as a ring in shared memory. A lane that installs a pipe end hands the kernel its
reference to the ring. Another lane of the process, in its own Worker, reads, writes and polls that
end with `ENDPOINT_IO` requests, which the kernel serves from its own mapping of the pipe. The
kernel asks the page for that mapping the first time it needs it and drops it once no end it holds
uses the pipe. A pipe a guest creates in its Worker reaches the page as a notice on its image's
attachment port, which the image counts before the lane installs an end, so the kernel's request
can arrive first. The request names the fs context that installed the end, and the page waits for
the notice by the rule a cursor request follows (below). The page serves a pipe only to an
installer of the root it was attached for. It checks each map the kernel asks for, and the
kernel's ends that name a pipe it already maps share that mapping. A refused map is not kept, so
the next end that names the pipe asks again. A pipe whose notice can no longer arrive
is answered with nothing: a transfer through it fails with `ENOTSUP`, and a release it needed is
reported. The process's last close of an end, from any lane, releases the reference: the
closing lane releases it itself when it installed the end and no operation is still using it, and
the kernel releases it otherwise, once those operations finish. A closing lane that goes away before
it reads the reply leaves the release to the kernel. A process with one lane makes no extra
request, and the kernel never maps its pipes.

The first kernel request under a WASI grant binds the call to the open descriptions of its
descriptor operands. A sibling can close or replace either number immediately. The call continues
on the original entries, and the next call sees the new slots. Narrowing a live entry's grant
still takes effect on the next request. Closing a slot releases the process's POSIX record locks
on that inode immediately. A call that still holds the description delays its final close,
including release of its OFD locks and retirement of its pipe end.

A replacement before that first request can change which file the kernel acquires.
The acquired description determines whether a sequential write appends or uses the cursor.
A positioned read can fill the guest's inode cache only while its slot still has the
incarnation that supplied the cache key. A cooperative open keeps its temporary directory
and file handles in the runtime band so they cannot take a held operand's number.

A relayed transfer also names the slot incarnation that supplied its local view. If a
replacement won the race to the first request, the kernel declines the stale view before
moving any bytes or claiming a cursor. The caller looks up the new binding and checks its
rights. A transfer that has already blocked stays on the acquired description.

Each descriptor of a relayed end, a dup included, has its own grant. The kernel checks
`fd_read` to read, `fd_write` to write and `poll_fd_readwrite` to poll. A descriptor already
closed when the call starts fails with `EBADF`, and a grant without the right fails with
`ENOTCAPABLE`, even when another descriptor's grant has it. A blocked relayed read
or write waits on its process directory's wake word under the same stop and signal checks as a
local one, so a signal interrupts it with `EINTR` and a job stop parks it. A pipe created under the
process's root notifies that word, so the wait sleeps until the pipe changes. A pipe from elsewhere
notifies a word of its own, so the wait rechecks every 10 ms, as a local end of such a pipe does.
Exec and spawn carry a relayed end by its kernel slot, and fork copies it with the rest of the
table. The kernel clones the slot into the child or exec successor and reserves a ring reference
of the end for that process through the page's map of the pipe, which the new table holds as its
own: the end stays open until every process that holds it has closed it, and the parent's close
never unmaps the child's end. A fork child exits with its parent, so it uses the parent's reference
and its close releases nothing; its exec successor reserves its own for the ends it keeps by slot.
The child's lanes reach the end through the relay. A successor whose exec rolls back releases its
references. The child's reads and writes each take an `ENDPOINT_IO` round trip, which a ring-mapped
end does not. Pipes a guest creates inside its own realm, which no page serves, hand the kernel no
ring: their ends release themselves on close as before.

A FIFO's ends are pipe ends the kernel itself holds. The kernel opens them in `vfs/kernel/fifo.ts`:
the first open of a FIFO with no ends asks the page for a new pipe, charged to the opener's root,
and every end of every process reserves on that pipe under one holder pid,
`KERNEL_FIFO_HOLDER_PID` (`0x7fffffff`), which the process table never issues. The pipe's
references are the FIFO's reader and writer counts, and the node keeps how many readers and
writers have ever arrived. A blocking `O_RDONLY` waits until a writer arrives and a blocking
`O_WRONLY` until a reader does; a reader or writer already open counts, and so does one parked on
the other side, so an opener that arrives and leaves again still releases it. A handled signal ends
the wait with `EINTR`, or restarts it when every handler is `SA_RESTART`, unless the partner already
arrived, and a job stop parks the waiting opener until it continues. `O_WRONLY | O_NONBLOCK` with no reader
fails with `ENXIO` before any pipe is made, `O_RDONLY | O_NONBLOCK` opens alone and polls without a
hangup until a writer arrives, and `O_RDWR` never waits. Every lane, the opener's included, reaches
a FIFO end with `ENDPOINT_IO`. When the last end closes the pipe retires, and its unread bytes go
with it: the next open makes a fresh pipe. A reader sees end of file only once no writer is open,
as on Linux, and a reader that stays open while writers come and go keeps reading each new writer's
bytes after that. The pipe stays charged to the root that made it: an end held in another root keeps
the retired creator root's charge until it closes, as Linux keeps a pipe inode while any holder
lives. Exec, spawn and fork carry a FIFO end by its kernel slot. Every copy refers to the one open
file description, which holds the end's place in the reader and writer counts, so the other side
sees end of file or `EPIPE` only when the last copy in any process closes. Every other open
path, such as `O_EMPTY_PATH`, a `posix_spawn` file action or the page's own file calls, refuses a
FIFO with `ENOTSUP`, and so does a runtime whose page serves no pipes.

A synthetic `/etc` file has the same text in every Worker, so another lane builds it itself and
shares only its open description's offset. The lane that opens the file posts the offset's 8-byte
cell to the page on its image's attachment port, under a random id that the file's kernel slot
carries. The image counts the post as it counts a pipe notice, so an exec or stop waits for it,
and a refused install withdraws it. Another lane reads, seeks, tells and polls with
`ENDPOINT_IO`, which the kernel runs on the cell: it asks the page for the cell the first time it
needs it, waiting for the post if the request arrives first, and drops it, and tells the page to
drop it, once the description is gone. The request names the fs context that installed the
description. A cell posted under another root is not served for it, whether the request found it
posted or waited for it. A read already waiting for the cell keeps its description even if a
sibling closes the last slot. The read finishes once the cell arrives, then releases the cursor.
A new read on a closed slot fails with `EBADF`. The installing lane counts its post before
installation, so by the time a request arrives the post is counted on its image. While an image of the root still has counted notices in flight, the request waits. Once
none does, an id still unknown was lost with an image whose stop gave up waiting for it: the page
answers with nothing, and every operation on that description from another lane fails with `EIO`,
while the opening lane keeps its own offset. A post that arrives after its description is gone
is dropped on arrival. `fd_read` claims the span it reads, so reads from both lanes never overlap.
`fd_seek` needs `fd_seek` in the slot's grant, and reading the offset (`fd_tell`, or `fd_seek` by
0 from it) either right; polling needs the right to poll. A root's retirement drops every cell its
processes posted, including one whose lane was killed before installing it.

The root's stdio under the default launcher are its page terminal destinations, and their kernel
slots name the destination. Another lane writes them through its own terminal output buffer,
which the page delivers to the same destination in the order the writes happened, and reads stdin
as end of file, as the first lane does. A host stream with no destination, such as a stream an
embedder passes as a Worker's stdio (`WorkerExecutor.stdio`) or the `Wasi` callback terminal, is a
callback in the Worker that made it: I/O on it from another Worker fails with `ENOTSUP`.

A pseudoterminal endpoint belongs to the process owner, which keeps its holds per process epoch
rather than per lane. The lane that installs one hands the kernel the epoch's hold. Another lane of
the process reaches the endpoint through its own image's owner request area, which the owner
serves only while the epoch holds it, so reads, writes, polls, `isatty` and ioctls such as termios
and window size behave as in the lane that opened it, and `fstat` of one opened through `/dev/tty`
names that device. A blocked read ends when the process does. A thread other than the main one
takes no catchable signal: its blocked read keeps waiting through one, which stays pending for the
main thread, and only a fatal signal, a stop or a continue reaches its wait. A handled continue
wakes it to wait again rather than failing it with `EINTR`. In a background job it counts SIGTTIN
and SIGTTOU as blocked whatever its own mask holds, as a Linux thread that blocks them does: its
read of the controlling terminal fails with `EIO` and its write goes through. The process's last slot of the endpoint
decides when the hold goes. The lane that closes that slot releases it when it installed it;
otherwise, or when that lane goes before reading its close reply, the kernel tells the page,
which hands the release to the owner. The epoch's end releases every hold it kept, so a release
that arrives after it does nothing. An exec moves the holds of the endpoints it carries to its
successor. Exec and spawn refuse a relayed synthetic file or terminal with `ENOTSUP`.

If the kernel cannot release a reference it holds, because the page no longer serves the pipe or
the relay failed to load, the page reports it as a runtime error. A lost filesystem kernel ends
the processes whose lanes it served, so their rings go with them.

## Unit tests without a browser

`@waffle-os/runtime/testing/filesystem` runs the production kernel host and page client in the
test process, joined by a `MessageChannel`, so Bun and Node unit tests get the same rooted
filesystems, handles, watches and errno codes as a runtime, with no browser or Worker.

```ts
import { Errno } from "@waffle-os/runtime";
import { createTestFilesystem } from "@waffle-os/runtime/testing/filesystem";

const fs = await createTestFilesystem({ storage: "disk" });
const project = await fs.root("/");
await project.mkdir("src");
await project.mkdir("src").catch((error) => error.errno === Errno.EEXIST); // true
await fs.dispose();
```

`root`, `sync` and `reconcile` match `runtime.filesystem`. `storage: "memory"`, the default, mounts
tmpfs at `/` with a 64 MiB budget you can change with `maxBytes`. `storage: "disk"` mounts diskfs
over an in-memory disk, the format IndexedDB and OPFS workspaces use, so `durability: "durable"`
publications return receipts. `dispose()` tears the kernel down as `runtime.dispose()` does. The
runtime and the kernel worker never import this module.

## Synthetic `/etc` files

Every root serves read-only `/etc/hosts`, `/etc/resolv.conf` and `/etc/services` without storing
them, and a physical file at the same path replaces the synthetic one. A memory root also serves
`/etc/machine-id` with a random machine ID for the runtime's lifetime; set `filesystem.machineId`
to choose the value, or to serve it from a persistent root. The rules are in
[Host ABI](host-abi.md#synthetic-etc-files).

## `/proc`

`/proc/<pid>` lists each process in the page's process directories by its pid: every adopted root
and every process a spawn or fork started. `/proc/self` names the caller's own. Each process
directory holds `cmdline`, `comm`, `stat`, `statm`, `status`, `fd/`, `task/` and, once the program is
known, `exe`. `/proc` reads
the process owner's rows directly, so a process appears as soon as its row is live and leaves when
its parent reaps it.

Between `fork()` and `exec` or exit, a child can read `/proc/self` and its own `/proc/<pid>`
files. The child inherits its parent's process group and session. Other processes cannot look
up the reserved pid. Until `exec` or exit, the child runs in the parent's execution image.
That image's clock still charges the parent for unparked time. The child's `utime` and
`cutime` read zero during this interval. The child joins the directory listing at `exec` or
exit. After `exec`, its own image reports CPU time starting from zero.

`status` reports `State:`, `Tgid:`, `Pid:`, `PPid:`, `Uid:`, `Gid:`, `NSpgid:` and `NSsid:` for
the selected task. The process files show the leader's state, even if a sibling is running.
Each task directory shows that thread's state.

| State | Meaning |
| --- | --- |
| `R (running)` | The task is running or has no active wait to report. |
| `S (sleeping)` | The task is parked in a synchronous wait or the group is stopping. |
| `T (stopped)` | Every thread of the process has stopped for a job-control signal. |
| `Z (zombie)` | The process has exited and its parent has not reaped it yet. |

A task waiting on a pipe, socket or futex shows `S`. A task reading its own state sees `R`
while the kernel serves the read. A group stop takes precedence over individual waits.
In `stat`, `wchan` is 1 for a waiting task and 0 for a running task. The process file
reports 0 for this field when the process has multiple threads.

`/proc/<pid>/task/` lists the leader under its pid and each live sibling under its task id.
Each directory holds `comm`, `stat` and `status`. The first field of `stat` and the `Pid:` line
in `status` identify the thread. `Tgid:` identifies its process. Use `runtime_proc.thread_id()`
to get the public task id. The number returned by `wasi.thread-spawn` is local to the Wasm
image and can coincide with a different task's id.

You can also open `/proc/<tid>` directly. A listing of `/proc` shows only process leaders,
and `/proc/self` names the caller's leader. The numeric directory has the same entries as
a process directory, including `fd/` and the group's `task/` list. For example,
`/proc/15/task/11/../..` leads back to `/proc/15` while both tasks belong to the group.
Shared threads use their image's credentials and descriptor table. A thread launched with
`processKind: "thread"` has its own image, credentials and descriptors.

A shared thread appears once the process owner has published its id and the filesystem
has attached its lane. It leaves when the owner retires it, even if the Worker is still
stopping. Parked threads stay in the list. Only running images contribute to the running
count in `loadavg`.

`stat` field 20 and the `Threads:` line in `status` count the same members that `task/` lists.
A zombie keeps `comm`, `stat`, `statm`, `status` and its leader in `task/` until reap.
Its `fd` directory lists only `.` and `..`, even through a descriptor opened before exit.
The size of `fd` counts open descriptors, so it falls to zero on exit. After reap,
`fstat` on the held `fd` directory fails with `ENOENT`. A `cmdline`
opened before exit reads empty from then on, as Linux's does once the image is gone.

An unreaped child that did not lead its session keeps its terminal number and foreground
group in `stat`. A session detach or hangup clears both fields. Reattaching or reusing
the same terminal leaves the zombie detached.

`stat`, `statm` and `comm` have Linux's layouts (`fs/proc/array.c`). `stat` puts the name
between parentheses unescaped, so a reader splits the line after the last `)`, as procps does.
Its start time counts clock ticks (100 a second) since the filesystem kernel started, which
`/proc` treats as boot. The kernel stamps it from its own clock when a process starts, by spawn
or fork, and an `exec` keeps it. Preview 1 reports linear memory size on bind and observes
growth at the next host call. WASI threads share one linear memory, so any thread can publish
its new size while the leader sleeps. A typed thread has a separate execution row with no
procfs memory sample. It and its shared threads report zero pages. The sampler publishes
each change with one atomic update tagged with the PID and image generation. After 32,767
images of the same PID, memory reporting stops and the count reads zero. Exec still works.
A failed exec keeps the current image and count. `stat` gives its size in bytes as `vsize`.
Waffle uses this size in 64 KiB pages to estimate `rss`, since browsers do not report physical
residency.
`statm` uses that page count for size and resident. Its other five fields are zero, as in
[gVisor](https://github.com/google/gvisor/blob/c872f43d235bd46711bfe60a11b57f7ba148cf51/pkg/sentry/fsimpl/proc/task_files.go#L930-L937).
An image with no memory sample and a zombie report zero pages.

`utime` estimates active wall time. Each executing image reports time since entry minus time
parked in synchronous waits, in 100 ticks per second. The process adds its threads' reports and
keeps them across `exec`. A new report arrives when the image parks or exits, so a busy loop
can run ahead of the displayed value. The browser can also pause execution outside a wait, which
counts toward the estimate. An asynchronous JavaScript adapter awaiting a promise after
entry counts as active too. `cutime` includes children the process reaped by waiting, along with
their reaped descendants. A peek or an automatic reap adds nothing. Browsers expose no separate
kernel CPU time, so `stime` and `cstime` are always zero. Page fault counts are zero too.
For a process with a controlling terminal, `stat` reports the device number of
`/dev/pts/N` as `tty_nr` and the terminal's foreground process group as `tpgid`. Without a
controlling terminal these fields read 0 and -1.

Writing to `/proc/self/comm` or `/proc/<pid>/comm` renames the process leader. To rename
one thread, write to `/proc/<tid>/comm` or `/proc/<pid>/task/<tid>/comm`. A shared thread
inherits its creator's name when the filesystem attaches it. Later writes change only
the selected task. A thread with its own program starts with that program's name. Each
write sets the name in `comm`, `stat` and `status` to the first 15 bytes or up to the
first NUL, whichever comes first. A trailing newline counts as part of the name.
The write returns the full byte count. `write(fd, "", 0)` clears the name and returns 0.
Reading `comm` then gives just a newline. Truncating the file, opening it with `O_TRUNC`
or calling `writev` with only empty vectors leaves the name intact.
The kernel checks the writer on every write. Writing another process's `comm` fails
with `EINVAL` even on an inherited descriptor. After reap, a write on a held descriptor
fails with `ESRCH`. Every other entry stays read-only.

After a thread exits, a fresh lookup of either path fails with `ENOENT`. An open file
can finish a read it started before exit. A new read at offset zero or a write to the
departed thread's `comm` fails with `ESRCH`.

The machine-wide files follow Linux's layouts in `fs/proc/`: `uptime`, `loadavg`, `stat`,
`meminfo` and `cpuinfo`, with `sys/kernel/pid_max` and `sys/kernel/osrelease`. Their numbers come
from the following sources.

- `uptime`, `stat`'s CPU lines and its `btime` use the same kernel clock as process start times,
  so `ps` computes the same start from `btime` and a process's start ticks. Each process slot contributes
  its active ticks to one virtual CPU, even after reap. The idle estimate subtracts those ticks
  from that CPU's uptime. The total CPU line sums the per-CPU ticks.
- `loadavg` samples runnable guest tasks every five seconds and reports the one-, five- and
  fifteen-minute averages with Linux's exponential decay. A delayed sample uses the current
  count for the elapsed intervals. The current numerator and `stat`'s `procs_running` count
  each executing thread once. A synchronous wait, including a blocked network call, stops
  that thread contributing to load. A guest reading these files waits for the filesystem
  reply, so the running count can be zero even for the reader. An asynchronous adapter
  waiting on a JavaScript promise still counts as runnable. A process with no active guest,
  including a page-hosted command root, counts once in the denominator only. The last pid,
  which `stat` also reports as `processes`, is the highest pid the kernel has run a process
  for. The kernel issues pids in order and never reuses them.
- `meminfo` reports the runtime's declared shared-memory budget as `MemTotal`. Each render
  subtracts the page's current reservations from that budget, with a minimum of zero, then
  rounds down to whole KiB. `MemFree` and `MemAvailable` both report this amount because Waffle
  has no estimate of reclaimable memory. Without a declared budget, all three fields report
  4 GiB, the address space of one wasm32 process. Other memory fields report zero.
- The filesystem kernel reads `navigator.hardwareConcurrency` once at startup in both
  browsers and Node. On Node 26 this equals `os.availableParallelism()`. `stat` lists one
  `cpuN` row per processor after the aggregate row. Each `cpuinfo` block contains only the
  `processor` number, starting at zero.
- `pid_max` is one past the largest pid the kernel issues. `osrelease` reports `6.12.0`.

The [Waffle libc profile](host-abi.md#libc-profile-imports) reads that CPU count for both
`sysconf` processor queries and that release for `uname`. Plain Preview 1 links keep one CPU
and release `0.0.0`. [Threaded programs](host-abi.md#threaded-program-imports) cannot import
the profile yet.

`pid_max` has Linux's mode 0644, but writing it fails with `EROFS`. The files Linux makes
`seq_file`s fail `SEEK_END` with `EINVAL`; the two `sys/kernel` files seek from their size of 0.

A pid is never reused, so each `/proc/<pid>` entry belongs to one process for its whole life,
across `exec`. A file opened before the process is reaped fails a new render with `ESRCH`; looking
up the path of a reaped pid, or listing a directory already open, fails with `ENOENT`. Across an
`exec`, `/proc` keeps showing the old program until the new image binds its context. A render
captures the leader and its threads together. If the leader, membership or selected image changes
during a render, the kernel takes a fresh snapshot. A change in the sampled wait state
also restarts a `stat` or `status` render.
If all eight attempts race a change, the call returns `EAGAIN` so other filesystem requests
can run.

An open `/proc` file keeps one render, like Linux's `seq_file`. A read at offset 0 renders the
whole file, and every later read of that open file, ranged or not, serves the same bytes until the
next read at offset 0. A shell reading `status` a byte at a time therefore sees one state of the
process, even if the process stops or execs meanwhile. A duplicated or inherited descriptor shares
the open file and its render. To see the process again, seek back to 0 or open the file again.
Once the process is reaped, the open file still finishes the render it holds; a new render fails
with `ESRCH`. A live lookup or stat refreshes the inode owner. A file, link or `task` directory held
across reap keeps that owner and its mode. The `task` directory has two links once all threads
are gone. The pid directory falls back to root ownership, as in Linux's `pid_getattr`. A held `cmdline`
still reports size 0, so `SEEK_END` returns 0.

An `exe` link reports size 0. A descriptor's `fd/N` link reports size 64 and mode
0500 for read, 0300 for write, 0700 for both or 0000 for search only. Neither size
measures the target. A held descriptor link keeps its size even after the descriptor
closes or the process is reaped. Reading either held link fails with
`ENOENT` for a zombie and `EACCES` after reap, following Linux 6.18. Linux 7.2 returns
`ENOENT` in both cases. A fresh path lookup after reap fails with `ENOENT`.

Random access differs from Linux on purpose. Linux renders again when `lseek` or `pread` moves to
an offset other than where the last read stopped; Waffle serves the kept render for every offset
but 0. Sequential readers, including `pread` at increasing offsets, see the same bytes either way.
The single rule keeps every non-zero offset of one open file consistent with the others and needs
no read position beside the file offset.

As on Linux, a `/proc/<pid>` file reports size 0: it has no length until it is rendered. Readers
read to end of file, and a whole-file read returns the render, bounded by its own length rather
than the reported size. `lseek` with `SEEK_END` follows Linux per file: `status`, a `seq_file`
there, fails with `EINVAL`, while `cmdline` and the directories seek from zero.
The `fd` directory uses zero as its seek origin even when `stat` reports a descriptor
count or the process has been reaped. Other files use their reported size unless they
are sequence files, which reject `SEEK_END`.

A spawned child's row goes live when the process owner commits the spawn, a moment before the
page attaches the child and records the program it asked for. In that window the child shows its
parent's `Name:`, ids, `cmdline` and `exe` with an empty `fd/`, as a Linux child shows its parent's
image between `clone` and `execve`. A fork child that exits without exec keeps its own start time,
name and ids until its parent reaps it. Changes to the parent's image or credentials leave the
zombie's identity intact. A spawned child whose parent has exited is not listed until the attach,
and a file opened in the window answers `ESRCH` if the parent exits before the attach: the only
case where a live pid does. A new root is not listed until the owner binds its context. A read
never waits for the attach. Once recorded, the program shows this way:

- `status` initially reports `Name:` as the requested executable's basename, cut at 15 bytes. Linux sets
  `comm` the same way, and a script keeps its own name. As on Linux, a newline in the name prints
  as `\n` and a backslash as `\\`, so a name cannot start a line of its own; other bytes print
  as they are.
- `cmdline` holds argv, each argument ending in a NUL byte. Once the program resolves, it holds
  the argv the program runs with. For a `#!` script that is the interpreter, its argument and the
  script path.
- `exe` appears when the program resolves, just before it starts, and links to the file the
  program was loaded from. For a `#!` script that is the interpreter's file. A registered program
  or host command loaded from no file, with no VFS lease, has no `exe`.

Until the program resolves, `readlink /proc/<pid>/exe` fails with `ENOENT` and `cmdline` holds
the argv the spawn asked for, much as a Linux child shows its parent's image between `fork` and
`execve`. The resolved record replaces the requested one whole, so a reader that sees `exe` also
sees the resolved `cmdline`. Only the page that runs the process can change its executable or argv.
Writing `comm` leaves both intact.

An embedder that runs its own guest as a root names that program with
`adoptRuntimeRoot(transport, { program: { executable, argv } })`. The children the root forks
then show that name and argv until they exec. A root that runs no guest of its own, such as a
command root, names none. `executable` must be a string and `argv` an array of strings, none
holding a NUL byte; otherwise the adoption fails with `EINVAL` before anything is admitted. The
name takes effect only when the adoption completes, so a failed adoption leaves no name behind, and
a process that already runs a program keeps its own.

`cmdline` keeps at most 4,096 bytes, as Linux did before 4.2. A longer argv is cut there, so
`ps` shows the first 4,096 bytes and `pgrep -f` cannot match text past that point. The program
itself still receives its whole argv.

See also [Persist the filesystem](guides/persist-the-filesystem.md),
[Committed filesystem watches](filesystem-watch.md) and [Startup observation](runtime-startup.md).
