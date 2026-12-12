# Waffle host ABI

Waffle exposes browser-side capabilities to WebAssembly guests without requiring a second runtime owner. The page creates one `createRuntime()` instance, and workers receive borrowed filesystem and process capabilities through explicit bootstrap messages.

## Ownership

`SharedFilesystem` owns the VFS kernel worker, its storage, the identity allocator and the filesystem's lifetime. A process receives a VFS identity, which carries its own shared-memory lane, and descriptor bindings; it never receives the page's filesystem owner or its disposal method. `Runtime.dispose()` fences admitted filesystem work, stops consumers only after quiescence, closes owned services last, and releases the duplicate-bundle ownership guard.

## Import index

Every Waffle import a guest can call, by module. The sections below specify them;
`bun run check:owners` fails when this index and the host's import tables differ.

- `runtime_proc`: `getpid`, `process_id`, `thread_id`, `thread_id_of`, `parent_process_id`, `cwd`, `exec_access`, `spawn`, `spawn_error`, `exec`, `fork_begin`, `fork_restore`, `fork_exit`, `fork_reserve`, `fork_resume`, `job_of`, `pipe`, `pipe2`, `tty_openpt`, `tty_open_peer`, `tty_ioctl`, `dup`, `fd_dup`, `fd_cloexec`, `fill_stdio`, `fd_kind`, `fd_reopen`, `read`, `write`, `waitid`, `wait_job`, `kill`, `kill_job`, `kill_group`, `setpgid`, `setsid`, `getpgid`, `getsid`, `probe_process`, `start_status`, `release_start_status`, `poll`, `interrupted`, `signal`, `signal_mask`, `signal_pending`, `claim_signal`, `sigsuspend`, `default_signal`, `itimer_get`, `itimer_set`, `timer_create`, `timer_settime`, `timer_gettime`, `timer_getoverrun`, `timer_delete`, `clock_nanosleep`, `inherited_fd`, `__waffle_fatal`
- `runtime_fs`: `path_open_cooperative`, `fd_reopen_alias`, `path_permissions_get`, `path_filestat_set_mode`, `fd_filestat_set_mode`, `path_filestat_ext`, `fd_filestat_ext`, `path_access`, `path_open_mode`, `path_create_directory_mode`, `path_mkfifo`, `path_truncate`, `nprocessors`, `uname_release`, `umask`, `chdir`, `fchdir`, `getcwd`, `path_realpath`, `path_probe`, `watch_open`, `watch_ready`, `watch_read`, `watch_next`, `watch_close`, `fd_flock`, `fd_lock`
- `runtime_shm`: `group_grow`, `shm_create`, `shm_attach`, `shm_detach`, `shm_pin`, `shm_route`, `shm_route_group`, `shm_accept`, `shm_unpin`, `shm_publish`, `shm_publication_open`, `shm_withdraw`, `futex_wait32`, `futex_wait64`, `futex_wake`, `futex_watch`, `futex_unwatch`, `parallelism`
- `runtime_net`: `socket`, `socketpair`, `bind`, `listen`, `connect`, `accept4`, `getsockname`, `getpeername`, `getsockopt`, `setsockopt`, `send`, `recv`, `sendto`, `recvfrom`, `shutdown`

## Host filesystem writes

`SharedFilesystem.writeFile` accepts options `{ mode?, exclusive?, durable?, ifContent? }`.
`mode` is a POSIX permission integer (`0..0o777`) applied verbatim on creation (`umask: 0`,
default `0o644`); overwriting an existing file preserves its mode and owner. `exclusive: true`
fails with `EEXIST` if the target exists. `ifContent` requests an atomic replace-only content swap
without following a final symlink or creating missing parent directories; it is mutually exclusive
with `exclusive` and `mode` and fails with `EAGAIN` when the entry is missing, non-regular, a
final symlink, or does not match `ifContent`. `chmod(path, mode)` follows symlinks across the full
page namespace, accepts integer modes `0..0o7777` (rejecting `S_ISUID | S_ISGID` everywhere and
the sticky bit on non-directories with `ENOTSUP`), and enforces read-only mounts (`EROFS`).
`remove` removes a path, optionally conditional on its content. `writeFileDurable` writes and
requests a sync. Page operations use the VFS worker host client.

## Process admission

`BrowserProcessBroker` reserves identities and descriptor bindings synchronously, then activates the lazy supervisor. Worker bootstrap receives a compiled module, argv, environment, filesystem connection and optional process transport. Source bytes must pass interruption admission: the interrupt rewriter runs on them at load time, unless the page registers them as [prepared](#prepared-programs), already instrumented at build time. A precompiled module is accepted only with explicit cooperative execution.

### Prepared programs

A program can be prepared at build time: `wafflify process --receipt` instruments it, runs the
fork transform when it imports `wafflify.suspend`, and writes a receipt beside it. The program is
then registered with its bytes and that receipt, as `prepared` on a `ProgramDefinition` with
`source` or on a `PackageProgram`. The receipt records:

- `revision`: the tool revision that prepared the bytes;
- `source` and `output`: size and SHA-256 of the bytes before and after processing;
- `profile`: `ordinary` or `supervised-thread`;
- `fork`: `continuation` when the fork transform ran, otherwise `null`;
- `functions`: `[output, source, count]` runs saying which source function each output function
  came from. Rewind copies, the resume bodies split from large copies and the functions
  outlined from large bodies map to the function they come from; imports and generated
  functions have no entry.

The loader compiles prepared bytes without the interrupt rewrite and without the cross-reload
store. It still checks and records everything the rewrite path does:

- the bytes' size and SHA-256 against `output`, before the in-page module cache is consulted;
- the profile, from thread inspection of the bytes, against `profile`;
- the instrumentation imports the profile needs;
- the `__wafflify_abi` export against `fork`;
- the module's memory declaration, its thread declaration and its default-launcher summary;
- with symbol diagnostics on, the module-name nonce and the source hash and function map.

Any mismatch, a malformed receipt, or a receipt from another tool revision is `ENOEXEC`.
Prepared bytes can't be prepared again, so a receipt from another revision names the rebuild.

Registration copies the receipt and freezes the copy, so a page that changes its receipt object
afterwards doesn't change what the loader checks. Registration only copies it: a receipt that
isn't plain data, such as one holding a function, is a `TypeError` when the program is
registered, while a receipt with a wrong shape is `ENOEXEC` when the program loads. This keeps
the load path the one place that reads a receipt, at the cost of reporting a malformed receipt
on first exec rather than at registration.

A receipt pins the bytes, the way a subresource integrity hash does, but it does not prove they
are the tool's output: that is the page's claim. The import check shows the instrumentation
imports are there, not that the checkpoints are. A prepared module stays interruptible, so the
threaded launcher accepts it where it refuses a cooperative module, and a program whose
checkpoints are missing can't be stopped while it runs CPU-bound code. Only the page registers a
prepared program, through a `ProgramDefinition` or a `PackageProgram`; no guest path can supply
a receipt.

A symbol sidecar binds to a module whose diagnostics carry its source hash, through the function
map. That holds for both paths: a module rewritten at load time maps its definitions past the
imports the rewriter added.

For programs prepared with the continuation fork profile, `runtime_proc.fork_reserve() -> i32`
and `runtime_proc.fork_resume() -> i32` both return `-ENOSYS` until the kernel implements the
fork transaction. On refusal, libc returns `-1` from `fork()` and sets `errno` to `ENOSYS`
without suspending the caller.

## WASI clocks

The WASI adapter supports REALTIME (0) and MONOTONIC (1). Both clock getters
return `EINVAL` (28) for process/thread CPU clocks (2/3) and unknown clock IDs,
without changing the output. Waffle keeps no per-guest CPU-time clock. Invalid output
spans return `EFAULT` (21). Poll clock subscriptions use the same supported IDs;
unsupported clocks produce events with `EINVAL`.

## File times

`fd_filestat_set_times` and `path_filestat_set_times` follow `utimensat(2)`. Each time is set
independently: `ATIM` or `MTIM` takes the given value, `ATIM_NOW` or `MTIM_NOW` takes the
filesystem clock, and neither leaves that time unchanged. A time with its `NOW` flag, or an
unknown flag bit, is `EINVAL` (28). With no time selected the call changes nothing. Any change
also sets ctime to the current time. Setting times needs no write permission: the one guest
principal owns every inode, and the owner may set times on a read-only file, as on Linux.

Filestat records report atime, mtime and ctime separately, with the full unsigned 64-bit
nanosecond value a guest set, including across reloads of OPFS and IndexedDB workspaces. The
filesystem clock has millisecond granularity. Writes and truncation set mtime and ctime; mode
changes and adding or removing a name set ctime. Reads do not update atime, as on Linux mounted
with `noatime`. Host-facing workspace metadata reports mtime in whole milliseconds.

## Process identity import

### Initial process cwd

`runtime_proc.cwd(buf_ptr: i32, buf_len: i32) -> i32` returns the caller's initial
cwd as a full UTF-8 byte count, excluding any NUL terminator. It writes the bytes
only when the count fits `buf_len`. A zero-capacity query or short buffer writes
nothing; no prefix or terminator is copied. The guest can query, allocate, and call
again. The path is preserved exactly, without normalization or filesystem lookup.

Both arguments use unsigned i32 address/length semantics. Every call validates the
whole supplied memory span, including zero-capacity queries and short buffers:
`ptr == memory size, len == 0` is valid; a pointer past memory or a span extending
past it returns `-EFAULT` (`-21`). Invalid non-i32 JavaScript arguments return
`-EINVAL` (`-28`). Memory is reacquired after reading process metadata, and caller
liveness is rechecked before copying. A dead, disposed, collected or foreign
worker-process caller returns `-ESRCH` (`-71`). Other failures retain signed WASI
errno. No output is written on failure. Existing fatal process guards may unwind
before the import runs rather than resume a guest with a selected fatal outcome.

The import reads only the authenticated caller's immutable process metadata. It
does not read or change `env`, `PWD`, the filesystem, or libc's current directory.
Spawn cwd must be absolute, NUL-free and representable as UTF-8. Direct roots set
it with `createRoot({ cwd })` / `reserveRoot({ cwd })`; shared roots set it with
`createWorkerProcessTransport({ cwd })`, and `adoptRuntimeRoot` retains that value
through lazy supervisor activation. Only omitted root cwd defaults to `/`.
Embedders with a real root cwd must pass it at root creation. Children snapshot
`SpawnRequest.cwd` into their existing transport and supervisor record.

This is a bootstrap query seam. The consuming guest must initialize its real libc
cwd before running application code; this import alone does not initialize it.

### PID

`runtime_proc.getpid: () -> i32` returns the caller's execution handle E. Waits,
signals, jobs and execution ancestry use that handle, including for a thread member.
`runtime_proc.process_id: () -> i32` returns the logical process PID P, and
`runtime_proc.parent_process_id: () -> i32` returns its immutable creation-parent PID Q.
P is positive; Q is zero for a root. All IDs fit a signed i32.

An ordinary child receives a fresh P equal to E and Q equal to its caller's P.
A spawn with `processKind: "thread"` receives a fresh E and copies the caller's whole
P/Q pair, including for nested threads. Omission or `"process"` selects an ordinary
process. Other values return `-EINVAL`. Opaque `worker` payload never selects membership.
The caller cannot choose another process to join. Parent or leader collection leaves
every admitted pair unchanged; this is creation ancestry, without dynamic reparenting.

`runtime_proc.thread_id: () -> i32` returns the caller's public task ID T. Its task
files are available through both `/proc/P/task/T` and `/proc/T`. A listing of `/proc` shows
only process leaders. A process leader has T = P = E and keeps that ID across
exec. For the main image of a `processKind: "thread"` row, T = E and P identifies
the group leader. Each shared secondary gets its own positive T, even when it runs
under a thread row. It shares that row's E and P. Signal and wait targets stay unchanged.

The Node and Worker `ProcessABI` constructors use `pid` for E and capture a frozen
P/Q pair from the required `ProcessABIOptions.processIdentity`. For a shared secondary
the managed launcher reads T once from the image's private park lane after the owner
grants entry and the epoch check passes. Without the owner, lane or a valid task ID,
the secondary cannot start. A signal-only Worker has no process identity imports.

All four queries take no arguments and work in a Wasm start section without activating
the supervisor. Each lookup reads a local ID without accessing guest memory, allocating
or sending a service or broker request. The Worker checks activity before and after
the lookup. During a job stop, that check can park the Worker until the job resumes
or terminates. The fork landing guard still applies.

`runtime_proc.thread_id_of: (selector: i32) -> i32` returns the public task ID of
another thread in the caller's program image. The selector is a local ID from
`wasi.thread-spawn`, or `1` for the image's main thread. libc maps its private
initial-thread value to `1` before calling. A local ID means something only in the
current execution row and image generation. Local 2 of a typed row is that row's
second thread, never the group leader's. The query reads no guest memory.

| Condition | Result |
| --- | --- |
| Pending fork landing | Traps, as every other import does |
| Borrowed fork child, or a host without a process owner | `-ENOSYS` |
| `selector < 1` or `selector >= 2^29` | `-EINVAL`, before any lookup |
| No granted, unretired thread with that local ID in the caller's current generation | `-ESRCH` |
| Local `1` | The row's execution ID E, the main thread's T |
| A shared secondary | Its T, which `/proc/P/task/T` names |

The process owner answers in one turn on the caller's own request lane. It checks the
caller's row incarnation, generation and admitting epoch, so an exec seal or exit ends
every answer even before the successor starts. A thread can be found once the owner
grants its start, before its first C instruction. A job stop keeps that binding.
Retirement ends it before the thread's physical stop. The owner never waits for the
target, reserves nothing and posts no attachment refusal. The caller acknowledges a job
stop while it waits and once the reply is ready, on the same request. A faulted owner
stays a transport error and never reads as a missing thread.

The answer describes that moment only. The thread can exit before the caller uses the
ID, and procfs still checks membership and access on every file operation. A guest
that does not import `thread_id_of` sees no change.

## Process groups and sessions

Every process belongs to a process group (`pgid`) and a session (`sid`) stored in the shared
process directory and serialized by the process owner Worker (`proc/owner/groups.ts`). All
members of a logical process (main image and threads) share one `(pgid, sid)` pair and move
together.

```text
runtime_proc.setpgid(pid: i32, pgid: i32) -> i32
runtime_proc.setsid() -> i32
runtime_proc.getpgid(pid: i32) -> i32
runtime_proc.getsid(pid: i32) -> i32
runtime_proc.kill_group(pgid: i32, signal: i32) -> i32
```

- `setpgid(pid, pgid)`: `pid == 0` names the caller's logical PID; `pgid == 0` names the
  target's logical PID. Returns `0` on success, `-EINVAL` (`-28`) for negative arguments,
  `-ESRCH` (`-71`) when `pid` is neither the caller nor a retained child of the caller, `-EACCES`
  (`-2`) when a parent targets a child whose `exec` has committed, and `-EPERM` (`-63`) when
  moving a session leader, a child in another session, or into a group that has no eligible
  member in the caller's session.
- `setsid()`: creates a new session and process group led by the caller's logical PID and
  returns that PID, or `-EPERM` (`-63`) if any eligible process in the directory already has
  `pgid == caller`.
- `getpgid(pid)` / `getsid(pid)`: `pid == 0` names the caller's logical PID. Returns the
  `pgid` or `sid` directly from the shared directory via its coherence seqlock, `-EINVAL` (`-28`)
  for negative `pid` on `getpgid` (POSIX permits `EINVAL`), `-ESRCH` (`-71`) for negative `pid`
  on `getsid` (matching POSIX/Linux), or `-ESRCH` (`-71`) when no eligible process with that
  logical PID exists in the caller's directory.
- `kill_group(pgid, signal)`: `pgid == 0` targets the caller's current process group. Delivers
  `signal` (or probes when `signal == 0`) once per logical process in the group, excluding the
  runtime root. Only the live leader can take a catchable signal. If it exits, no other member
  takes its place. `SIGKILL` and any terminating catchable delivery retire every execution row of
  each targeted logical process (including typed threads in independent jobs). Returns `0` when
  at least one eligible target matched, `-EINVAL` (`-28`) for negative `pgid` or invalid signal,
  or `-ESRCH` (`-71`) when no eligible member exists in the group. Stop signals (`SIGSTOP`,
  `SIGTSTP`, `SIGTTIN`, `SIGTTOU`) and `SIGCONT` route through the process owner's logical stop
  state machine for each matched logical process.
- Membership visibility: in-flight reservations, running processes, and unreaped exited or
  signaled zombies retain their `(pgid, sid)` membership and keep their process group alive
  until reaped; `start-failed` rows never join a group and are invisible to `getpgid`, `getsid`,
  `setpgid`, `setsid`, and `kill_group` while keeping their wait status. Like `kill`,
  `probe_process`, and `process_id`, these five imports are provided by `ProcessABI` (for
  managed runtime processes); a custom `ProcessService` that omits them returns `-ENOSYS` (`-52`).
- Spawn attributes: `SpawnRequest` accepts optional `pgroup?: number` (`0` makes the child lead
  its own group in the parent's session; a positive integer joins an existing group in the
  parent's session) and `setsid?: boolean` (`true` makes the child lead a new session and
  group; `setsid: false` normalizes to unset). Supplying both effective attributes returns
  `-EPERM`; supplying either effective attribute on `processKind: "thread"` returns `-EINVAL`;
  invalid or foreign-session `pgroup` returns `-EPERM` (or `-EINVAL` if negative or
  non-integer). Validation runs before `SPAWN_FDS` and is re-checked atomically at directory
  commit so concurrent group changes and exits never publish an invalid membership.

## Descriptor kind import

`runtime_proc.fd_kind(fd: u32) -> i32` looks up the caller's current descriptor table
and returns the underlying resource's kind, or `-EBADF` (`-8`) for an invalid,
closed or never-opened fd. It is nonblocking and non-consuming: it reads no payload,
does not retain the endpoint or change the shared cursor, and requires no descriptor rights.
Inherited, duplicated and remapped bindings report the real underlying resource, not a
kind inferred from WASI preview1's filetype (which has no FIFO value).

| Value | Kind                                |
| ----: | ----------------------------------- |
|     0 | Other / unknown                     |
|     1 | Pipe (either runtime_proc endpoint) |
|     2 | Terminal                            |
|     3 | Regular file                        |
|     4 | Directory                           |
|     5 | Socket stream                       |

These values are append-only: existing numbers must never be reused or renumbered.
Guests must not interpret preview1 `UNKNOWN` as a pipe.
The shared `ProcessABI` exposes the import in host and worker process adapters;
the browser's signal-only worker namespace also exposes it without activating the
process service. The descriptor number itself (including stdio 0, 1 and 2) never
determines its kind.

### Poll state

`poll_oneoff` marks every fd event it writes with a poll state, in `eventrwflags` bits that
Preview 1 leaves unused. Bit 0 keeps its Preview 1 meaning, `HANGUP`.

| Bit      | Name      | Meaning                           |
| -------- | --------- | --------------------------------- |
| `0x8000` | `REVENTS` | The event carries the state below |
| `0x0100` | `IN`      | `POLLIN`                          |
| `0x0400` | `OUT`     | `POLLOUT`                         |
| `0x0800` | `ERR`     | `POLLERR`                         |
| `0x1000` | `HUP`     | `POLLHUP`                         |
| `0x2000` | `NVAL`    | `POLLNVAL`                        |

Each state bit is Linux's `poll` value shifted left by 8, and `0x0200`, Linux's `POLLPRI`, stays
clear. A subscription fires when its state holds its own direction's bit, `ERR`, `HUP` or `NVAL`.
libc's `poll` joins the events of one `pollfd` and masks them to the requested events as Linux
does. A failed event is marked too: a closed descriptor is `NVAL` and one without the poll right is
`ERR`.

- A pipe or FIFO reports its whole state as Linux's `pipe_poll` computes it, whichever direction
  was subscribed. A reading end reports `IN` while bytes are queued and `HUP` once no writer is
  left. A writing end reports `OUT` while the buffer has room and `ERR` once no reader is left.
  The Preview 1 hangup bit remains set on reader loss.
  Without `FileSystem.descriptorControl`, stdio has both read and write rights. A `PipeEndpoint`
  writer supplies its own `Readiness.poll` when the last reader closes. Custom pipe streams
  should also supply this field when the descriptor rights do not identify the open end.
  A `Stream` with `kind: "pipe"` reports its queued bytes in `Readiness.nbytes`. One that
  omits it reads as drained once its writers close.
- A pseudoterminal end reports its whole state as `n_tty_poll` computes it. The master is `IN`
  while the slave's output waits, `OUT` while its input has room, with or without a slave, and
  `HUP` once the last slave closed. A slave whose master closed is `IN | OUT | ERR | HUP`, as
  `hung_up_tty_poll` reports it. The terminal table sets this state in `Readiness.poll`.
- A stream socket, kernel or Preview 1 host, reports its whole state as Linux's `tcp_poll` and
  `unix_poll` compute it. It is `IN` while bytes wait or once its receives are shut, by the peer's
  FIN, a reset or `SHUT_RD`; `OUT` while it can send; `HUP` once both directions are shut; and
  `ERR` while an error waits for `SO_ERROR` or a read. A TCP socket is also `OUT` once its sends
  are shut, by `SHUT_WR` or a reset, where a Unix stream socket stays `OUT` only while its send
  buffer has room. A Unix stream peer's close shuts both directions, and resets the survivor with
  `ECONNRESET` when the closing end left bytes unread. A loopback TCP close resets the peer in
  place of its FIN, as `tcp_close` does, when the closing end left bytes unread or set `SO_LINGER`
  to zero seconds, and a listener's close, TCP or Unix, resets the connections it never accepted.
  The reset leaves `ECONNRESET` pending: a read reports it once, after any queued bytes, then end
  of file, and a TCP write reports it once, then fails with `EPIPE`. Once the peer's FIN had
  arrived, reads end at end of file, and `EPIPE` waits in `SO_ERROR` and for the next TCP write. A
  Unix stream write fails with `EPIPE` and leaves the error for the read. A TCP connection already
  shut both ways ignores a reset, as `tcp_reset` does. A TCP peer's clean close leaves the survivor
  open, as a FIN does. Its next write succeeds and draws the reset. A TCP send on a socket that
  never connected, including a bound or listening socket, reports any pending error first and then
  fails with `EPIPE`, as in `sk_stream_wait_connect`. A Unix stream send fails with `ENOTCONN`.
  A fresh socket that is neither connecting nor listening reports `OUT | HUP`.
  A nonblocking connect to a closed loopback port, including port zero, returns `EINPROGRESS`.
  Once refused, a nonblocking TCP socket reports `IN | OUT | ERR | HUP`. The first send, read or
  `SO_ERROR` query takes `ECONNREFUSED` and clears `ERR`. Reads then return EOF and sends fail with
  `EPIPE`. The next connect reports the refusal, or `ECONNABORTED` if the error was already taken,
  and leaves the socket unconnected. Until that connect, `listen` fails with `EINVAL` even after a
  read of `SO_ERROR`. It neither binds the socket nor consumes the refusal. An intervening shutdown
  returns `ENOTCONN`, preserves the pending error and makes later connects and listens fail with
  `EINVAL`, as in `inet_shutdown`.
  A blocking connect returns the refusal directly and leaves the socket unconnected. A full
  loopback backlog refuses immediately without a pending error. A retry can connect as soon as
  the listener has room.
  A connecting socket reports nothing, and a listening socket only `IN`, while a connection waits.
  A datagram socket is `IN` while a datagram waits or once its receives are shut, `OUT` while it
  can send, `HUP` once both directions are shut, and `ERR` while an error waits, which does not
  make it `IN`, as `datagram_poll` reports.
- Any other stream reports the subscribed direction only: `IN` when readable for a read
  subscription, `OUT` when writable for a write subscription, and `HUP` on a hangup, which ends
  `OUT`. A stream whose readiness failed reports its error alone: `NVAL` for `EBADF`, `HUP` for
  `EPIPE` and `ERR` for any other error.

`poll_oneoff` also takes a subscription tag Preview 1 leaves unused: `3`, `FD_STATE`
(`EVENTTYPE_FD_STATE`), laid out as `FD_READ`'s `subscription_fd_readwrite`. It watches a
descriptor with no direction, as Linux's `poll` watches a `pollfd` whose events are 0. It fires
only when the descriptor's state holds `ERR`, `HUP` or `NVAL`, so a socket with unread bytes, muted
by a program that is not reading it, never wakes the wait. Its event has type `3`, `nbytes` 0 and
the marked state, computed as for `FD_READ`. A stock host refuses tag `3` with `EINVAL`.

Waffle's libc reads the state from a marked event in `poll`, `ppoll`, `select` and `pselect` (see
`docs/wasi-libc.md`). A stock Preview 1 host marks no event, and libc's `poll` keeps upstream's
mapping for its events. The Waffle command profile subscribes to `FD_STATE` when a descriptor
requests neither reads nor writes. A plain Preview 1 link never sends this tag.

## Guest pseudoterminals (TTY)

Guests open and configure POSIX pseudoterminal pairs through the process owner's single
terminal subsystem (`proc/tty/`):

- `runtime_proc.tty_openpt(flags: i32, out_fd: i32) -> i32`:
  Allocates a new locked pseudoterminal master, writes its descriptor number at `out_fd` (`u32 LE`),
  and returns `0` or `-errno`. Supported `flags` bits are `1` (`O_CLOEXEC`), `2` (`O_NONBLOCK`),
  and `4` (`O_NOCTTY`); unknown bits return `-EINVAL` (`-28`). Out-of-bounds `out_fd` returns
  `-EFAULT` (`-21`) without allocating a slot. Returns `-ENOSPC` when all 64 PTY slots are live.
- `runtime_proc.tty_open_peer(master_fd: i32, flags: i32, out_fd: i32) -> i32`:
  Opens the slave peer of `master_fd`, writing the new descriptor number at `out_fd` (`u32 LE`)
  and returning `0` or `-errno`. Fails with `-EACCES` while the pair is locked (`TIOCSPTLCK`),
  `-ENOTTY` when `master_fd` is not a TTY master, `-EBADF` for a closed descriptor, or `-EINVAL`
  for unknown `flags`. Unless `O_NOCTTY` (bit `4`) is set, a session leader without a controlling
  terminal acquires the pair as its controlling terminal.
- `runtime_proc.tty_ioctl(fd: i32, request: i32, arg_ptr: i32) -> i32`:
  Executes Linux-generic terminal ioctls on a TTY master or slave descriptor:
  `TCGETS`, `TCSETS`, `TCSETSW`, `TCSETSF` (60-byte musl `struct termios`),
  `TIOCGWINSZ`, `TIOCSWINSZ` (8-byte `struct winsize`),
  `TIOCGPGRP`, `TIOCSPGRP`, `TIOCGSID`, `TIOCGPTN`, `TIOCSPTLCK`, `FIONREAD` (4-byte integer pointer),
  `TIOCSCTTY`, `TIOCNOTTY`, `TCFLSH`, `TCSBRK`, `TCXONC` (direct integer argument), and
  `TIOCGPTPEER` (direct `flags` integer; installs and returns the new slave fd `>= 0`).
  Returns `0` (or the new fd for `TIOCGPTPEER`) on success, or `-errno`.

Both master and slave endpoints report `fd_kind === 2` (`terminal`), WASI `fd_fdstat_get`
filetype `FT_CHAR` (`2`), share open-description `FDFLAG_NONBLOCK` across `dup`/`spawn`/`exec`
aliases, support blocking and nonblocking WASI `fd_read`/`fd_write` and `runtime_proc.read`/`write`,
and publish readiness and wake notifications in the root's shared `TtyTable`.

Job control on controlling terminals follows POSIX semantics:

- `VSUSP` defaults to `0x1a` (`^Z`) in `struct termios.c_cc`; with `ISIG` enabled, input matching
  `VSUSP` (when not `_POSIX_VDISABLE` / `0`) echoes `^Z` (unless `NOFLSH` or `!ECHOCTL`) and
  delivers `SIGTSTP` to the foreground process group.
- Background reads on a process's controlling terminal return `-EIO` when `SIGTTIN` is ignored or
  blocked or the process group is orphaned, and otherwise deliver `SIGTTIN` to the caller's process
  group (pausing until resumed or failing with `-EINTR` if `SIGTTIN` is caught).
- Background writes when `TOSTOP` is set, and background mutating terminal ioctls (`TCSETS*`,
  `TCFLSH`, `TCSBRK`, `TCXONC`, `TIOCSPGRP`), return `-EIO` for an orphaned process group and
  otherwise deliver `SIGTTOU` to the caller's process group (proceeding directly if `SIGTTOU` is
  ignored or blocked).
- A process group becomes newly orphaned when its last member whose parent lives in a different
  process group of the same session exits or leaves the group. If the newly orphaned group contains
  at least one stopped logical process, the process owner sends `SIGHUP` followed by `SIGCONT` to
  the group.

## Descriptor flags and duplication

Each binding in a process's descriptor table carries a close-on-exec flag. It belongs to the
binding, not to the shared open description, so duplicates and other processes keep their own.

```text
runtime_proc.pipe2(out_ptr: i32, flags: u32) -> i32
runtime_proc.fd_dup(fd: u32, target: u32, flags: u32) -> i32
runtime_proc.fd_cloexec(fd: u32, mode: i32) -> i32
runtime_proc.fill_stdio(fd: i32) -> i32
```

Flag bit 0 is close-on-exec. `runtime_proc.pipe(out_ptr)` is `pipe2(out_ptr, 0)`, and
`runtime_proc.dup(fd)` creates a binding without the flag. `pipe2` sets the flag on both ends
before it returns. Other `pipe2` flag bits return `-EINVAL` (`-28`).

A process holds at most 4096 descriptors, numbered 0 to 4095: the kernel allocates every number
below that limit and keeps the numbers above it for the runtime's own descriptors, which guest
calls cannot reach. A descriptor table without a kernel numbers up to `0x7fffffff`.

`fd_dup` uses bit 1, EXACT, to choose between two forms. Without EXACT it binds the lowest free
descriptor at or above `target`, as `F_DUPFD` does. A `target` above the process's highest
descriptor number returns `-EINVAL`, and a valid `target` with no free descriptor at or above it returns `-EMFILE`
(`-33`). With EXACT it binds exactly `target`, as `dup3` does. The new binding is in place at
`target` before the replaced binding's close cleanup and release run; both always run, and a
failure in either goes to the table's teardown owner and does not fail the call. An EXACT `target` above the highest descriptor number returns `-EBADF` (`-8`), and `target == fd` returns
`-EINVAL`, because a same-number `dup2` changes nothing and libc answers it itself. The new
binding has the flag only when bit 0 is set. It shares the source's description and rights,
but not its preopen metadata. A closed `fd` returns `-EBADF`, and other flag bits return
`-EINVAL`.

`fd_cloexec` mode `0` clears the flag, `1` sets it, and `2` returns it as `0` or `1`. Other
modes return `-EINVAL`, and a closed `fd` returns `-EBADF`. These calls do not wait.

A language runtime that needs all three standard streams can call `fill_stdio` for each
missing descriptor. It binds a read-write null device at exactly fd 0, 1 or 2. Reads return
EOF and writes discard their bytes. It grants no directory rights, opens no path and leaves
the launch snapshot returned by `inherited_fd` unchanged. An existing binding keeps its
rights and flags, even when another thread installs it first. Both cases return zero.
Other numbers return `-EINVAL` and a reserved slot returns `-EBUSY`. Ordinary launches
still leave unbound standard descriptors closed.

`spawn` and `exec` drop every `{ parent, child }` binding whose `parent` descriptor has the
flag, before anything else reads the request. A program that wants such a descriptor in the
new image duplicates it to a descriptor without the flag first, as `dup2` does on Linux. New
bindings in the child or successor start without the flag. The flag is set inside the call
that creates or duplicates the binding, so no `spawn` or `exec` can see a binding before its
flag. Plain Preview 1 `path_open` takes no close-on-exec flag. A libc caller that wants the
descriptor marked from the start uses `runtime_fs.path_open_mode` with oflags bit 64.
A separate `fd_cloexec` call changes an existing binding. Another thread can spawn between
two calls.

## Inherited descriptor list

`runtime_proc.inherited_fd(index: u32) -> i32` returns the `index`th descriptor the process
started with, in ascending numeric order, or `-ENOENT` (`-44`) past the end. The list is a
snapshot taken in the worker after launch bindings are installed (and after an executor's
`beforeBindings` hook) and before instantiation: open stdio and every `runtime_proc` binding at
its child number, excluding preopened directories. Later `dup`, open or close calls do not
change it. It reports numbers only; use `fd_kind` for the kind and `dup` to take a reference.
Programs that forward descriptors to a child or resolve `/dev/fd/N` use this list instead of
probing a descriptor range. Sparse bindings cost one entry each. Runtime child workers start
with stdio closed unless a binding targets fd 0, 1 or 2; a page-root worker retains its default
stdio terminals.

## Reopen an existing descriptor

`runtime_proc.fd_reopen(fd: u32, oflags: u32, fdflags: u32, rights_base: u64, out_fd_ptr: u32) -> errno`
returns **positive WASI errno**, or zero after writing the lowest free fd as a little-endian
`u32`. The output span is checked before opening or truncating anything (`EFAULT`, 21).
`oflags`, `fdflags` and rights use the same bits as preview1 `path_open`; inheriting rights
are zero for this import. `fd_kind` on success reports the source's kind.

For regular files, the new description retains the same inode, even after unlink, starts
at offset zero, and owns its flags independently of the source description. `TRUNC` resizes
the inode to zero, `APPEND` selects EOF for each write, and fdstat retains `NONBLOCK`.
`path_open`, `fd_fdstat_set_flags`, and `runtime_proc.fd_reopen` return `ENOTSUP`
(58) for `DSYNC`, `RSYNC`, or `SYNC` before changing files or descriptors.
Explicit `fd_sync` and `fd_datasync` still invoke the backend barrier. `CREAT` or `EXCL` returns `EINVAL` (28),
`DIRECTORY` returns `ENOTDIR` (54), and unknown flag bits return `EINVAL`.

A regular-file reopen is a fresh open of the inode, and the filesystem's open decides its
[access](permissions.md) as Linux's `may_open` does: from the caller's uid and groups, the inode's
owner and mode, and the mount. A write-only descriptor can reopen for reading when the inode
permits reading. A write or `TRUNC` open of a file on a read-only mount fails with `EROFS` (69),
before the mode is consulted, as on a read-only Linux filesystem; a write or `TRUNC` open the mode
refuses fails with `EACCES` (2). The same rules answer an open by name. After those inode and
mount checks, the kernel still checks the source descriptor's own rights: a reopen asking for
access they do not cover fails with `EACCES` (2), so reopening never widens a descriptor whose
rights were narrowed. A write open (the libc's `O_WRONLY` or `O_RDWR`, which
`path_open_mode` carries) or a `TRUNC` open of a directory fails with `EISDIR` (31) on any mount,
by name or through a descriptor name. `O_DIRECTORY` on a regular file fails with `ENOTDIR` (54)
before access is checked. The caller's
live `/` preopen must carry `PATH_OPEN`, every requested right must fit the root preopen's
inheriting rights, and `TRUNC` requires the root preopen's `PATH_FILESTAT_SET_SIZE` right.
The source descriptor must also carry any requested [mode-mutation rights](#inode-mode-mutation)
in the corresponding base or inheriting mask. A missing root preopen or missing right returns
`ENOTCAPABLE`, errno 76.

Pipes, terminals, sockets and directories receive a new binding to the **same** description, like
`dup`, rather than a new cursor or flags. Requested rights must fit the source's rights
(`EACCES`); directory truncation returns `EISDIR` (31). Invalid or closed descriptors
return `EBADF` (8). Both process adapters and signal-only browser workers expose the import;
it does not require a spawn or process-service activation.

### Descriptor path behaviour

WASI `path_open` recognizes `/dev/fd/N`, `/proc/self/fd/N`, `/dev/stdin`, `/dev/stdout` and
`/dev/stderr`, plus normalized relative equivalents, only through the `/` preopen or a
directory binding for the filesystem root. Other directory bindings use ordinary filesystem
resolution. Root and any existing real ancestor directories still require search permission;
absent ancestors belong to the virtual namespace. Traversal checks components before processing
`.` or `..`; absolute link targets and `..` follow the [symbolic link rules](#symbolic-links)
of ordinary filesystem resolution. A trailing slash or `/.` requires a directory source
(`ENOTDIR`, 54, otherwise), before any truncation. They resolve against the **calling process's
current descriptor table**, including inherited/remapped stdio and fd 3 when the root preopen
has moved. They use the same reopen operation, while also checking the path-open directory's
rights and the requested inheriting rights. A missing descriptor returns `ENOENT` (44), not
`EBADF`. `N` is a decimal number without a leading zero, as Linux's `name_to_int` reads it, so
`/dev/fd/03` names no descriptor and returns `ENOENT` too. On Linux each name is a symbolic link to an open file, and opens treat it as one.
`O_CREAT` opens it without creating anything, `O_CREAT | O_EXCL` returns `EEXIST` (20), and
`O_CREAT | O_DIRECTORY` returns `EINVAL` (28) here as on every name. An open without the follow
flag finds the link, unless a trailing slash follows it, and fails as it does on any
[final link](#symbolic-links): `ENOTDIR` (54) with `O_DIRECTORY` and `ELOOP` (32) otherwise.
`path_filestat_get` asks the filesystem first. When the filesystem has no entry for one of these
names, a stat with the follow flag reports what `fd_filestat_get` reports for the descriptor, as
following Linux's `/proc/self/fd` links reaches the open file. A stat without the follow flag
does not reach the descriptor unless a trailing slash follows the name. Because `path_open` checks
these names before the filesystem, a filesystem entry at one of them answers `stat` but not an
open. With no filesystem entry at `/dev/null`, `path_filestat_get` reports what
`fd_filestat_get` reports for an opened `/dev/null`, with or without the follow flag: a character
device (filetype 2) numbered 1:3 with mode `0666`, size 0 and one fixed inode on the device
number of the runtime's own files, described with [file identity](#file-identity). When the
entry there is a character device numbered 1:3, such as devfs's node, every null device descriptor
is that node: `fd_filestat_get` of one, however it was opened, inherited or passed, reports what
`path_filestat_get` of the name does, as Linux reports the device node's inode. `fd_filestat_get`
looks the name up when it runs, through the same lookup `path_filestat_get` uses. Any other entry
there, such as a regular file, leaves the descriptor on the runtime's own null inode, while
`path_filestat_get` reports the entry.
`runtime_fs.path_open_cooperative` does the same when it confirms an alias. `O_TRUNC` empties a
regular file and leaves a terminal, pipe, devfs device such as `/dev/zero` or `/dev/full`, or other
stream alone, so a shell's `echo x > /dev/stderr` works and `O_WRONLY | O_TRUNC` opens
`/dev/full`, whose write then fails with `ENOSPC` (51). As on Linux, `O_TRUNC` asks for write
permission on the file (`EACCES`, 2, otherwise) and empties it even in a read-only open, in
`path_open` and spawn open actions alike. `fd_pread` of a devfs device reads what `fd_read` reads:
zeros from `/dev/zero` and `/dev/full`. These are WASI-only virtual names: the filesystem does not
install per-process entries or symlinks.

`Wasi` neither checks an open's access nor truncates for an `O_TRUNC` open itself. A `FileSystem`
given to `new Wasi({ fs })`, such as one an embedder passes through
`@waffle-os/runtime/adapter/worker`, receives the access as `access` and the flag as
`truncate: true` in the intent of `retain`, `reopen` or `create`. In that same open it must refuse
an access the caller lacks (`EROFS` on a read-only mount, `EACCES` from the inode's mode), empty a
regular file, and leave a device, FIFO or other kind untouched. Waffle's kernel-backed filesystem
does this in the kernel's open.

A `wasi-libc` pathname open requests rights derived from the root preopen's inheriting mask,
which includes both extended [mode-mutation rights](#inode-mode-mutation). When `path_open`
reopens a regular-file descriptor alias, Waffle keeps requested mode-mutation bits that the
source descriptor holds in the corresponding base or inheriting mask. The other requested
rights still need authorization from the live root preopen and inode policy. Explicit
`runtime_proc.fd_reopen` calls return `ENOTCAPABLE`, errno 76, when the source descriptor
lacks a requested mode right.

A regular-file stdout/stderr opened with `APPEND` does not force a later reopen to append.
For example, redirecting `echo x >/dev/stderr` with `TRUNC` leaves exactly `x\n`, even when
stderr's original description had `APPEND`. Reopening with `APPEND` (`>>`) preserves old
bytes and appends `x\n`. Neither operation advances the source description's offset or
changes its flags. Pipes and terminals keep shared-stream behaviour.

### Symbolic links

A browser worker running over the whole filesystem preopens the filesystem root as `/`. When
a process's `/` preopen opened the filesystem root (however its path is spelled), every
Preview1 path call resolves the way Linux does inside that namespace. Path arguments are still
relative to the directory descriptor they name. The decision is taken at guest entry, after
exec has installed the descriptors it keeps, and holds for the life of the process image even
if the guest later closes or renumbers the `/` preopen.

- An absolute link target names a path from `/`, so resolution restarts at the filesystem root.
- `..` climbs above the directory a call starts from, up to `/`, where it stays. A descriptor
  for a directory that has since been removed still climbs to the parent it had, as on Linux;
  names inside the removed directory return `ENOENT` (44).
- A lookup that follows more than 40 links returns `ELOOP` (32); 40 is allowed.
- `path_readlink` returns the target exactly as written.
- Calls that do not follow the last component leave a final link alone: `path_filestat_get` and
  `path_open` without the follow flag (`path_open` then returns `ENOTDIR`, 54, with
  `O_DIRECTORY`, as Linux's `do_open` does, and `ELOOP` otherwise), unlink, rmdir and rename. A
  trailing slash demands a directory, so stat, open and readlink follow a final link when the
  path ends in `/` (readlink of `link/` then returns `EINVAL`, 28), while unlink, rmdir and
  rename return `ENOTDIR` (54) for it.
- Calls that create their last component (`path_create_directory`,
  `path_create_directory_mode`, `runtime_fs.path_mkfifo`, `path_symlink` and the new name of
  `path_link`) do not follow it and return `EEXIST` (20) for any existing entry, including a
  file, a FIFO or a dangling link named with a trailing slash, as Linux's `filename_create`
  does. A missing name with a trailing slash is `ENOENT` (44) for every one of them except a
  directory, which `path_create_directory` creates. `path_link` looks its source up first, so a
  missing source is `ENOENT` (44) whatever the new name is. A `path_open` or
  `runtime_fs.path_open_cooperative` with `O_CREAT` of a name ending in `/` creates and follows
  nothing. Once its parents resolve it returns `EISDIR` (31) whatever the last component is,
  including `/dev/null` and the other virtual entries, except that a last component of `.` or
  `..` with `O_EXCL` returns `EEXIST` (20).
- For `path_open`, a path that reaches `/dev/null`, `/dev/stdin`, `/dev/stdout`, `/dev/stderr`,
  `/dev/fd/N` or `/proc/self/fd/N` through a link or `..`, from any directory, opens the same
  virtual entry as spelling that path out; a physical file at one of those paths never stands
  in for it. Lookups continuing below a directory descriptor's alias (`/dev/fd/N/name`) use
  that directory and its real parent, within the same 40-link budget.

### Synthetic `/etc` files

Waffle serves these read-only files in `/etc` from one table, without storing them:

| Path               | Served on               | Contents                                                                      |
| ------------------ | ----------------------- | ----------------------------------------------------------------------------- |
| `/etc/hosts`       | every root              | `127.0.0.1 localhost` and `::1 localhost ip6-localhost ip6-loopback`          |
| `/etc/resolv.conf` | every root              | `nameserver 127.0.0.1` and `options timeout:5 attempts:2`                     |
| `/etc/services`    | every root              | common ports from the IANA service name registry                              |
| `/etc/machine-id`  | roots with a machine ID | `machine-id(5)`: 32 lowercase hexadecimal characters and a newline (33 bytes) |

- **Machine ID:** Set explicitly via `filesystem.machineId` / `WasiOptions.machineId`. A memory
  root without one gets a random value for the runtime's lifetime. A persistent root has a
  machine ID, and so serves `/etc/machine-id`, only when `filesystem.machineId` is set. Every lane
  the runtime creates carries the same value, so all workers and spawned processes observe it,
  and the page reads it from `runtime.filesystem.machineId`.
- **File shape:** Each is a regular file with mode `0444`, one link, zero timestamps, its own
  inode number outside every backend's range, and the size of its contents.
- **Empty root preserved:** No `/etc` directory or file node is created in the VFS tree.
  `stat("/etc")` still returns `ENOENT` unless a physical `/etc` exists. Directory listings never
  show the synthetic files, including a listing of a physical `/etc`, and with no physical
  `/etc` any other name in it returns `ENOENT`.
- **Physical override:** Unlike `/dev/null`, a real file or symlink at one of these paths always
  takes precedence, as a whole: a physical `/etc/hosts` replaces the synthetic one and nothing is
  merged. If a physical `/etc` directory exists without the entry, both `/etc/<name>` and
  `openat(etcFd, "<name>")` serve the synthetic file while still enforcing `/etc`'s search
  permissions.
- **WASI & host calls:** `path_open` (read-only), `path_filestat_get`, `path_permissions_get`,
  `path_probe`, `path_realpath`, `fd_fdstat_get`, `fd_filestat_get`, `fd_read`, `fd_pread`,
  `fd_seek`, `fd_tell`, `fd_dup`, `fd_reopen`, and `runtime_proc.fd_kind` (returns `3`, regular
  file) all support the synthetic files. Write, truncate (`O_TRUNC`), and `fd_filestat_set_size`
  return `EACCES` (2); `O_CREAT | O_EXCL` returns `EEXIST` (20); `O_DIRECTORY` or a trailing slash
  returns `ENOTDIR` (54).
- **Descriptors:** An open synthetic file is one open description: `dup`, spawn inheritance,
  descriptor transfer and the process's other threads share its offset, while `/dev/fd/N` and `fd_reopen` open the file again at
  offset 0, including in a spawn's staged actions. A spawn request names an inherited synthetic
  file by its table entry, and the process owner regenerates the contents from the root, failing
  with `EINVAL` when the root does not serve that file. A transfer between workers carries the
  contents, and the receiver refuses contents that no root serves for that file.

The same rules hold on every filesystem backend, since they all resolve through one tree.
Any other preopen layout, such as `/` mapped to a subdirectory or only non-root preopens,
keeps each lookup beneath the directory it starts from: an absolute target or a `..` that
would leave it returns `EPERM` (63).

## Cooperative descriptor opens

Guests with a logical descriptor table use these `runtime_fs` imports. Both return zero on
success or a positive WASI errno.

```text
path_open_cooperative(dirfd:u32, dirflags:u32, path_ptr:u32, path_len:u32, oflags:u32,
                      rights_base:u64, rights_inheriting:u64, fdflags:u32,
                      expected_alias:i64, out_ptr:u32) -> i32
fd_reopen_alias(fd:u32, oflags:u32, fdflags:u32, rights_base:u64, out_fd_ptr:u32) -> i32
```

`path_open_cooperative` requires the live `/` preopen backed by the filesystem root and a
relative POSIX byte path free of NUL bytes. It validates the pathname and the full eight-byte
result span before lookup. Directory search permissions and the symlink limit apply to
the original components. The filesystem holds the final inode and parent through the open.

An `expected_alias` of `-1` requests an ordinary open. Its result is two little-endian
`u32` words `[0, fd]`. Ordinary lookup includes `/dev/null` and the synthetic `/etc` files.

An `expected_alias` in `0..0xffffffff` confirms a direct logical alias and returns
`[1, logical]`. Direct aliases include `dev/stdin`, `dev/stdout`, `dev/stderr`, `dev/fd/N`,
and `proc/self/fd/N`, with repeated slashes or interior dots allowed. Confirmation rejects
`O_CREAT` and `O_EXCL` and performs no open or truncate. A mismatched or indirect alias
returns `ENOTCAPABLE` (76). Alias continuation or a trailing slash returns `ENOTDIR` (54).
A backend without guarded lookup support returns `ENOTSUP` (58).

After confirmation the guest resolves the logical number in its own table and passes the
retained endpoint’s WASI descriptor to `fd_reopen_alias`. Reopen checks the live root
preopen’s `PATH_OPEN` and inheriting rights, plus `PATH_FILESTAT_SET_SIZE` for truncation.
It rejects create and exclusive flags. Regular files reopen at offset zero with inode
access checks. Streams and virtual files intersect rights with the source description.
Standard Preview 1 `path_open` retains its four-byte result and process descriptor semantics.

## Executable access queries

`runtime_proc.exec_access(path_ptr: i32, path_len: i32, cwd_ptr: i32, cwd_len: i32) -> i32`
checks whether `path` is currently admissible for execution from `cwd` without loading or
compiling a module, opening descriptors, or launching a process. `path` must be non-empty,
valid UTF-8, and NUL-free; `cwd` must be valid UTF-8, NUL-free, and either empty (`""`,
resolving relative paths against the caller's live kernel working directory) or absolute
(starting with `/`). Out-of-bounds memory spans return `-EFAULT` (`-21`); invalid UTF-8,
empty `path`, NUL bytes, or a non-empty relative `cwd` return `-EINVAL` (`-28`). Phase 1
`fork()` child mode returns `-ENOSYS` (`-52`).

The query runs the same live `ExecutableRegistry.check(...)` policy as `spawn` and `exec`
(including `CommandPrograms`, `noexec` mounts, symlink/shebang depth and cycle checks, and
raw VFS `\0asm` header detection) and returns `0` or a negative WASI errno: `-ENOENT` (`-44`),
`-EACCES` (`-2`), `-ENOTDIR` (`-54`), `-ELOOP` (`-32`), `-ENOEXEC` (`-45`), `-EINTR` (`-27`),
`-ESRCH` (`-71`), `-ENOSYS` (`-52`), `-ENOTSUP` (`-58`), `-EAGAIN` (`-6`), or `-EIO` (`-29`).
The result is point-in-time: `spawn` and `exec` revalidate the live file and binding at commit.

Worker guests submit `exec_access` over an 8-byte shared completion cell owned by
`WorkerProcessClient` (lazily allocated and reused only after observing completion) and wait on
the process directory wake word using sample-before-check ordering with no timer backstop. A
deliverable handled signal atomically cancels a pending cell, detaches it so no unsettled cell is
reused, and passes the interruption to the `RestartClass.SYS` signal-restart loop: when the guest
exports `__waffle_signal_dispatch`, the host attempts to dispatch pending handled signals and
retries the query only when dispatch completes with either no handler having run or every handler
that ran requesting `SA_RESTART`, returning `-EINTR` (`-27`) otherwise (including when dispatch is
deferred or capped); when the guest has no dispatcher, `-EINTR` (`-27`) is returned directly with
the signal left pending. Fatal signals unwind immediately. The broker bounds total in-flight VFS
`exec-access` queries per process (including cancelled queries still settling in the VFS) to 8,
returning `-EAGAIN` (`-6`) when full, and aborts in-flight checks on revocation, image
replacement, or disposal.

In-process synchronous hosts with a non-VFS standalone `ExecutableRegistry` evaluate
`exec_access` synchronously via `execAccessSync`; in-process JavaScript embedders query
`ProcessSupervisor.execAccess(pid, path, cwd)`. A relative `path` with an empty `cwd` resolves
against the caller's filesystem context, which the process table does not know: the embedder
passes it as the `filesystemContextKey` option (for a `WorkerProcessBroker`, its
`filesystemContextKey(transport)` option), and without it such a query returns `-ENOTSUP` (`-58`).
Absolute paths need no context. An unmigrated single-thread in-process Wasm
guest running against an async VFS receives `-ENOTSUP` (`-58`); migrate such guests onto a
Worker host (`WorkerProcessClient` + `WorkerProcessBroker` / `BrowserProcessBroker`). Poll
subscription kind 5 is retired and returns `-EINVAL` (`-28`).

## Process image replacement

`runtime_proc.exec(ptr: i32, len: i32) -> i32` replaces the calling process's
executable. The UTF-8 JSON request is `{ executable, argv, env, cwd, fds?, exactDescriptors? }`, with
the same executable lookup, shebang handling, argument rewrite, environment policy,
and `{ parent, child }` descriptor bindings as spawn. The environment and descriptor
list are complete. Supplying `job`, `jobLifetime`, `worker`, `processKind`, `cgroup`, `pgroup`,
`setsid`, `fileActions`, `signalMask`, `signalDefault`, or `searchPath` returns `-EINVAL`.

Both `runtime_proc.spawn` and `runtime_proc.exec` accept `exactDescriptors: true` with `fds`
omitted or `[]` (combining `exactDescriptors: true` with non-empty `fds` returns `-EINVAL`).
Under `exactDescriptors: true`, the runtime snapshots every live descriptor, preserves exact
numbers for non-`FD_CLOEXEC` descriptors, drops `FD_CLOEXEC` descriptors, suppresses default
stdio and root preopen synthesis, preserves the caller's live kernel working directory by
reference (whether or not `fileActions` change it, and even when no VFS descriptors are
inherited), and compacts surviving implicit preopens into the lowest free slot `>= 3` in
ascending fd order while keeping their names and attenuated rights. Relative executable
lookups, relative or empty `searchPath` entries, and relative `#!` interpreters resolve
against that retained kernel working directory; when the retained directory has no resolvable
pathname (for example, it was unlinked), relative lookups and relative `#!` interpreters fail
with `ENOENT` and relative or empty `searchPath` entries are skipped rather than falling back
to `request.cwd` or launch metadata, while absolute executables and absolute interpreters still
succeed. Explicit-fd `exec` (`exactDescriptors` omitted or `false`) clears exact-table mode and
applies its explicit `cwd` and descriptor bindings.

`runtime_proc.spawn` also accepts:

- `fileActions` (requires `exactDescriptors: true`): ordered `posix_spawn` actions (`open` with
  wasi-libc POSIX `O_*` flags and optional `mode`, rejecting `O_DSYNC`/`O_RSYNC` as `-ENOTSUP`,
  `close`, `dup2` clearing `FD_CLOEXEC` even when `oldFd === newFd`, `chdir`, `fchdir`, and
  `closefrom`). Actions run on a reversible staged successor context; any failure leaves the
  parent's working directory, descriptors, and advisory locks untouched. At each `open`, `chdir`,
  and `fchdir` action in action order, the staged table must still hold a live root (`/`) preopen
  pointing at the filesystem root (closing it in an earlier action revokes subsequent path actions
  with `-ENOTCAPABLE`), and its attenuated WASI rights (`PATH_OPEN`, `PATH_CREATE_FILE`,
  `PATH_FILESTAT_SET_SIZE`/`FD_FILESTAT_SET_SIZE`, `PATH_FILESTAT_GET`, and inheriting read/write
  access) are enforced; descriptors opened by an `open` action have both `rightsBase` and
  `rightsInheriting` capped by the authorizing root's `rightsInheriting`. Staged `open` actions
  resolve through the same ordinary guest open namespace as `path_open` (`/dev/null`,
  `/dev/stdin`, `/dev/stdout`, `/dev/stderr`, `/dev/fd/N`, `/proc/self/fd/N`, and the synthetic
  `/etc` files) against the staged descriptor table and root rights cap, and answer as
  `path_open` does: `O_CREAT` on a descriptor name opens it, `O_EXCL` finds it (`-EEXIST`), and
  `O_CREAT` of a name ending in `/` is `-EISDIR` once its parents resolve. Empty pathnames
  in `open` or `chdir` fail with `-ENOENT` at action execution time. Leaving a named preopen
  behind an empty slot `>= 3` returns `-EINVAL`.
  A FIFO open uses the same partner and nonblocking rules as `path_open`. Later actions wait
  for it to finish. A failed spawn leaves earlier filesystem changes such as newly created
  files in place. Once the owner claims the spawn, handled signals and job stops wait until
  it settles. Retiring the caller cancels the pending spawn without repeating any actions.
- `searchPath`: optional colon-delimited `PATH` string (rejected on `exec` and rejected with
  `-EINVAL` when `executable` contains `/`) instructing executable admission to resolve a bare
  `executable` name against `searchPath` at the child's final retained working directory after
  file actions complete, preserving `EACCES` over `ENOENT`/`ENOTDIR`.
- `signalMask` and `signalDefault`: unsigned 64-bit decimal strings encoding POSIX signal sets
  (`bit signal - 1`). A new process leader's mask is chosen once, in this order, with or
  without `exactDescriptors`:
  1. An explicit `signalMask` wins, including `"0"`.
  2. Otherwise a [shared secondary](#signal-mask) of a process row passes its own mask.
  3. Otherwise a main image passes the process mask.
  4. Otherwise an own-memory member, or a shared secondary that a member created, passes its
     logical leader's mask while the leader's row is retained, and an empty mask if
     collection wins first.

  `SIGKILL` and `SIGSTOP` are never blocked. Dispositions follow their own rules, whichever
  mask is chosen: with `exactDescriptors: true`, `SIG_IGN` dispositions are inherited unless
  named in `signalDefault`, `HANDLE` always resets to `DEFAULT`, and `SIGKILL`/`SIGSTOP` remain
  `DEFAULT`. An own-memory member's child takes them from the leader while its row is
  retained, and starts with default dispositions if collection wins first. Without
  `exactDescriptors`, the child starts with default dispositions.

Success unwinds the old image and never returns to it. The PID, parent, job,
children, waiters, cancellation authority, signal cells, and outcome remain owned
by the same process. The old Worker and its memory admission ticket stop before
the replacement's memory is admitted. The parent's wait and job cleanup observe
only the final image's result. Replacement does not publish process native return
or terminal stop between images.

Exec also preserves P/Q. A thread-kind caller or a leader with another logical member
returns precommit `-ENOTSUP`. Published undelivered reservations and pending adapter
acquisitions count. Cancellation, selected exit and logical collection do not release
membership; owned no-consumer rollback or full cleanup including native return does.
A completed member's unconsumed result alone does not block exec. The owner neither
waits for nor terminates siblings to make exec eligible. Thread publication checks
the caller's current image and retirement before exposing its handle, on both host
and guest paths. The owner closes image admission before its final logical-sibling
check. Plain singleton exec ignores unrelated directory intents; shared-memory group
exec retains its directory-wide intent guard. Successful replacement admits threads
only from its successor image.
A thread spawn whose row is already published, but whose second admission check has
not yet run when exec closes image admission, returns `-ESRCH` even though the
caller's image stays current.

Validation, descriptor staging, executable lookup, and module loading or compilation
failures return negative WASI errno before commit. The caller remains usable, and
`spawn_error(0, ...)` contains the diagnostic for that attempt. Invalid guest spans
return `-EFAULT`. Unsupported socket bindings, roots, threaded images,
and executors without an owned Worker return `-ENOTSUP`. A service without exec
returns `-ENOSYS`; a missing common wake or revocation registration returns
`-ENOTSUP`. Each attempt clears the previous diagnostic. The `-ENOTSUP` for threaded
images is about the calling image, which cannot be replaced while it runs threads. A
threaded target whose selected launcher cannot start threads fails executable admission
with `-ENOEXEC` instead, like any other image the launcher cannot run.

Reservation, Worker construction, adapter setup, instantiation, and other failures
after commit end the process with ordinary exit status 126 and a host diagnostic.
A previously selected fatal signal keeps its outcome. Handled signal dispositions
reset to default, ignored dispositions stay ignored, and a pending terminating
signal prevents replacement launch. Handled signals are not consumed while the
import waits. The signal mask and pending deliveries survive exec, as on Linux: a
handled pending signal whose disposition resets to default stays pending while blocked or
when its default terminates, and is discarded when unblocked with a default that ignores
it. Only an unblocked pending signal whose new default terminates ends the process.

A shared-memory caller can replace itself only with a fully resolved target registered
through `Runtime.registerHostAdapter`. The exact current non-root Worker must be the
group's sole launched member. Reserved or retained members and unresolved same-directory
spawn or adapter acquisitions cause precommit `-ENOTSUP`. The owner orders this check
against concurrent spawn intents and closes the group to later joins in one synchronous
transition, after target lookup and before signal reset. It never cancels an earlier join
or waits for a child to finish to make the caller eligible. Unlike Linux, Waffle can refuse
such a replacement for the entire time an unrelated sibling in the same root waits for a
FIFO in a spawn action. Other roots can still replace their images.

The host target retains the exact program and launcher registration through lookup and
source stop. Guest JSON, environment, module contents, paths and adapter names supply no
host classification. The target cannot acquire its own guest Worker, group or typed-thread
image through the process service. It can spawn ordinary child processes. The original
group remains charged until source filesystem and controller fences, native termination,
controller stop and adapter cleanup all succeed. Any failed stop retains the old member
and its memory charge. This transition does not cancel descendants or change PID-only KILL.

### Descriptors and preopens across exec

Aliases retain one shared open description, file offset, and file status flags.
Pipes retain an independent same-PID lifetime for the successor, so rollback cannot
close the caller and successful replacement introduces no EOF gap. Every unlisted
descriptor closes. The successor also removes unlisted bootstrap stdio and preopens;
it does not recreate filesystem authority that the request omitted.

An explicitly listed preopen retains the source binding's name, rights, and live
filesystem capability. Preopen metadata belongs to each binding: listing a preopen
and its ordinary duplicate preserves discovery metadata only on the preopen binding.
This preservation is specific to exec; ordinary spawn keeps its existing behavior.

`inherited_fd` excludes preopens. A shell must discover or cache its live root
preopen separately and include it explicitly in the exec request. Use its original
live descriptor as `parent`. Choose the lowest free `child` descriptor at or above
3 among the final non-preopen bindings, so a hole cannot stop libc's preopen scan.
Waffle transfers the original name and reduced rights automatically; a JSON request
cannot supply or widen that metadata. Do not substitute a newly opened root.

For the default single-root bootstrap, the root is initially within fd 3 through
`3 + original inherited binding count`, including an occupied fd 3. A caller can
cache it with `fd_prestat_get` and `fd_prestat_dir_name` before its own opens and
closes create holes. The successor's `fd_prestat_get` and ordinary `path_open`
then use the explicitly retained capability. Omitting it leaves no root preopen.

## Transport contracts

Filesystem and process transports use shared-memory completion and readiness words plus message-port control. Descriptor bindings retain independent capability pins while duplicate bindings may share an open-file cursor. Termination selects one atomic outcome; cleanup acknowledgement and filesystem quiescence are separate facts.

### Descriptor and preopen placement

When a worker receives inherited descriptor bindings, every binding target is validated and reserved before the WASI descriptor table is initialized. Preopens are then placed at the lowest free descriptor at or above fd 3, skipping all reserved targets. This keeps ordinary guests at fd 3 while preserving every inherited binding's exact descriptor number, including sparse high targets.

Only descriptors created with preopen metadata are reported by `fd_prestat_get`; an inherited stream or other non-preopen descriptor returns `BADF`. The root preopen, its rights and metadata, and its filesystem retain/release ownership move together when fd 3 is reserved. Binding installation happens after this placement and before WebAssembly instantiation, so a module start section observes the final descriptor layout. A spawn's kernel clones can sit at the parent's numbers until their bindings move them, which frees those numbers, so binding installation ends by moving each placed preopen down to the lowest free descriptor at or above fd 3. A preopen a binding installs keeps its number.

### Typed wait results

Child waits use canonical `runtime_proc.waitid`, while job waits use `runtime_proc.wait_job`:

```text
runtime_proc.waitid(idtype: i32, id: i32, options: i32, out: i32) -> i32

WaitIdResult (20 bytes, little-endian)
offset  0: i32 si_pid     child logical PID, or 0 when WNOHANG finds no ready child
offset  4: i32 si_code    CLD_EXITED (1), CLD_KILLED (2), CLD_STOPPED (5), CLD_CONTINUED (6), or 0
offset  8: i32 si_status  exit code (0..255), signal number, or 127/126 for START_FAILED
offset 12: i32 si_uid     0
offset 16: i32 si_signo   SIGCHLD (17), or 0 when si_pid == 0

runtime_proc.wait_job(job: i32, flags: i32, out: i32) -> i32

WaitResult (8 bytes, little-endian)
offset 0: u32 kind   0 = EXITED, 1 = SIGNALED, 2 = START_FAILED, 3 = STOPPED, 4 = CONTINUED
offset 4: i32 value  exit code, signal number, positive WASI errno, stop signal, or 0
```

`waitid` selects direct child processes by `idtype`: `P_ALL` (`0`, ignores `id`), `P_PID` (`1`,
positive `id`), or `P_PGID` (`2`, `id == 0` selects caller's live process group). `options`
requires at least one event bit from `WEXITED` (`4`), `WSTOPPED`/`WUNTRACED` (`2`), or
`WCONTINUED` (`8`), and optionally `WNOHANG` (`1`) and `WNOWAIT` (`0x01000000`); any unknown bit
or empty event mask returns `-EINVAL` (`-28`). `waitid` validates `out..out+20` before scanning or
consuming. When `WNOHANG` matches live children with no ready event, `waitid` writes 20 zero bytes
and returns `0` (never `-EAGAIN`). Blocking `waitid` parks under `RestartClass.SYS` (`SA_RESTART`
retries, non-`SA_RESTART` returns `-EINTR`). `WNOWAIT` performs a generation-checked non-consuming
peek. If no matching child exists (including after all matching children auto-reap under `SIG_IGN`
or `SA_NOCLDWAIT`), `waitid` returns `-ECHILD` (`-12`). `wait_job` continues to write the 8-byte
`WaitResult` preserving typed `START_FAILED` (`kind = 2`, positive WASI errno) and returning
`-EAGAIN` (`-6`) on non-blocking pending waits. Actual program exits 126 and 127 remain
`{kind: 0, value: 126/127}` in `WaitResult`; `start_status` distinguishes `START_FAILED` from
real exits 126/127.

Host/browser `ProcessExit` keeps a named `error`, Linux-style `code`, and
`status: null` for startup failures. The shared atomic startup tag remains 3;
it is separate from guest WaitResult kind 2. These are the eight produced errors:

| Error   | Host code | Guest WASI value | Cause                                                                                                     |
| ------- | --------: | ---------------: | --------------------------------------------------------------------------------------------------------- |
| ENOENT  |         2 |               44 | Missing executable or missing path component                                                              |
| EACCES  |        13 |                2 | Directory, non-regular node, non-executable regular file, file on a `noexec` mount, denied ancestor search, missing launchability, or command-root policy refusal (script, host command, host adapter, non-Wasm file, or disallowed cooperative module) |
| ENOTDIR |        20 |               54 | A file used as a directory, including a trailing slash on a file                                          |
| ELOOP   |        40 |               32 | Symlink loop, bounded interpreter-script recursion, or an interpreter cycle                               |
| ENOEXEC |         8 |               45 | Executable regular file without a supported image/shebang on guest exec/spawn, invalid/unsupported Wasm at rewrite/compile, or absent/noncallable `_start` or non-memory `memory` export |
| ENOMEM  |        12 |               48 | Allocation failure during loading or host/Worker setup                                                    |
| EAGAIN  |        11 |                6 | Process/setup resource capacity exhausted after reservation                                               |
| EIO     |         5 |               29 | Other loader or host setup failure                                                                        |

Executing a directory or non-regular file uses EACCES, not EISDIR. Symlink loops during executable
lookup map to ELOOP. Loader, network, digest and arbitrary adapter exceptions are not evidence of an
invalid executable and do not become ENOEXEC. RangeError allocation failures map to ENOMEM.
Filesystem connection, Worker construction, postMessage and early Worker error failures use EIO
unless they carry a known allocation/capacity cause.

Spawn reserves synchronously and returns its PID before asynchronous executable
admission and Worker creation. Before that return, capacity failures return
`-EAGAIN` (`-6`), allocation failures return `-ENOMEM` (`-48`), and invalid requests
return `-EINVAL` (`-28`); there is no collectable child/job for a rolled-back
reservation. Explicit BADF, SRCH and CHILD authority errors stay distinct.
Filesystem capacity errors are normalized only at spawn, not other ABI calls.
After the PID return, setup failures are collected as START_FAILED with the honest
errno above; they cannot retroactively change the spawn call's return value.
The process owner serves every spawn. An embedder that builds a `ProcessABI` over its own
service supplies the owner either as `ProcessService.requestSpawn` or as the `requestSpawn`
option on `ProcessABIOptions`, which takes precedence. With neither, `spawn` returns `-ENOSYS`
(`-52`) before it reads the request.

The initial Worker request carries the authoritative outcome before any dynamic
process import. The instantiate phase and executor ready hook run only after
validating callable `_start` and exported WebAssembly memory. A later exit notice
or numeric completion cannot replace the atomic typed startup outcome. Errors
after execution starts remain ordinary execution failures.

The public `@waffle-os/runtime/adapter/host` entry exports `startFailure(error)` to normalize host setup
errors into the same typed result. Consumers must not duplicate that errno mapping.

### Spawn error details

```text
runtime_proc.spawn_error(pid: i32, buf: u32, capacity: u32) -> i32
```

This nonblocking, non-consuming query returns the UTF-8 byte count of copied diagnostic
text, without a NUL terminator. PID `0` reads this caller's latest synchronous `spawn`
failure. Every `spawn` attempt clears that value first; a successful reservation leaves
it empty. Other imports do not overwrite it. A positive PID reads a retained direct
child's startup diagnostic, with the same child authorization as `start_status`.
Read it before consuming `wait` or `wait_job`. Collection discards the diagnostic along
with the process row; it never retains a process or job just for error reporting.

The text includes error names, messages, scalar code/errno fields, up to eight nested
causes, and a bounded original stack. Unknown thrown values, circular causes and throwing
accessors remain diagnosable. Fields and total output are truncated; the final text is at
most 4,096 UTF-8 bytes and ends on a complete code point. It is diagnostic text, not a
machine-readable error schema. Errno remains the authoritative result of `spawn`,
`start_status` and `wait`; this query changes none of their values or lifecycle rules.

A zero capacity or short buffer writes nothing and returns the required count. A sufficient
buffer receives all bytes. The entire supplied span is validated even for an empty result;
an invalid span returns `-EFAULT` (`-21`). Invalid PID or non-i32 JavaScript arguments return
`-EINVAL` (`-28`). A live child without a startup failure returns zero. A producer that has
selected startup failure but has not finished copying its text returns `-EAGAIN` (`-6`);
cooperatively yield and query again without re-subscribing to an already-ready startup
notification. If the producer cannot copy its diagnostic, it publishes an empty completed
result instead; the original startup errno remains available. Unauthorized or collected children
return `-ECHILD` (`-12`). A dead, disposed, collected or foreign caller returns `-ESRCH`
(`-71`). A custom process service without the diagnostic query returns `-ENOSYS` (`-52`)
for positive PIDs. No output is written on an error. Caller-local details become inaccessible
when the caller exits or its service is disposed.

Standalone outcomes created with `outcomeWord()` keep their diagnostic storage in the same
shared buffer as the terminal word. Raw-buffer reservations use that complete factory-created
buffer, so separate views and structured clones observe the same publication. An isolated
eight-byte buffer is not a complete standalone outcome.

A browser worker may select START_FAILED before its ordered error message reaches
the broker. Startup queries can observe that result immediately, but consuming waits
and inherited-descriptor release remain gated on the final error acknowledgement (or
an observed worker failure). The supervisor handles the selected startup failure once,
regardless of which producer selected the result; a competing exit or signal emits none.
The generic worker does not also emit this startup diagnostic.

Every launched image is a child its process owner admitted, so a parent always consumes its
START_FAILED. The typed outcome and the optional `spawn_error` query let that parent inspect the
failure. Waffle's generic startup fallback writes zero bytes to the child's stdio, pipes or
terminal, including failures during registry resolution, lazy loading, invalid Wasm, missing
`_start` and adapter entry. The full error and stack are reported once through the broker's
host-side diagnostic channel (`onError`, or `console.error` by default), the same channel used for
worker cleanup errors. A registered controller's `startFailed(error, active)` hook still runs
unchanged; adapters own any output from that hook. The parent owns its user-facing diagnostic and
may print a shell error or emit a spawn error. This policy applies to every generation, including
grandchildren and retained orphan spawns. There is no configuration switch.
The page releases the child's inherited descriptors, stderr included, only after the error
acknowledgement. The child's Worker may close its own copy of a pipe earlier, so a reader can see
EOF before the acknowledgement, but it never receives bytes from Waffle.

A controller's `startFailed` hook may return a promise. The supervisor keeps finishing ownership
and the child's descriptors until it settles or disposal cancels it. The hook receives an
`active()` predicate and must stop writing when it becomes false. A rejected promise or a thrown
error is reported to the host error sink. Disposal reports ECANCELED and releases ownership even
if the hook never settles; late settlement cannot repeat cleanup or change the result, and the
selected child outcome is never replaced.

A shell maps START_FAILED ENOENT (WASI 44) to status 127, other startup errors to
126, signals to 128 + signal, and actual exit codes unchanged. A Node/Bun-style
guest instead emits a spawn error for START_FAILED (with the named errno and null
exit status); real exits 126/127 use its ordinary exit-event path. Neither policy
requires a Bun-specific Waffle import.

## Observing child startup

```text
runtime_proc.start_status(pid: i32) -> i32
runtime_proc.release_start_status(pid: i32) -> i32
```

This non-consuming query applies to retained direct children, with the same caller
and child authority as `waitid`. A reserved PID alone does not prove successful startup.
When a `spawn` request sets `"observeStart": true` (as libc `posix_spawn` does), ProcessOwner
reserves an admission-bounded receipt slot (up to 4,096 concurrent unreleased entries per parent,
returning `-EAGAIN` when full) that retains the settled `0` or `-ECANCELED` startup receipt even
if the child exits and auto-reaps under `SIG_IGN` or `SA_NOCLDWAIT` before the caller observes it.
Callers release the slot with `runtime_proc.release_start_status(pid)` once startup is observed;
ProcessOwner clears all remaining slots on parent exit or `exec`, and never recreates a released
entry on later auto-reap. `START_FAILED` children are never auto-reaped and never generate `SIGCHLD`.

| Return               | Meaning                                                 |
| -------------------- | ------------------------------------------------------- |
| `-EAGAIN` (`-6`)     | Admission, instantiation or setup is still pending      |
| `0`                  | Executable entry was committed successfully             |
| Positive WASI errno  | START_FAILED, using the seven values in the table above |
| `-ECANCELED` (`-11`) | Exit or a signal won before executable entry            |
| `-ECHILD` (`-12`)    | Unknown PID, not a direct child, or already collected   |

Success stays observable through immediate exit, later signals and cleanup, until
collection. Startup errors are likewise repeatedly observable without consuming a
wait result. Cancellation preserves the actual exit/signal for ordinary `wait`;
it does not replace it with a startup error. Startup observation does not wait for
descriptor release or the host filesystem quiescence fence.

Poll subscription **kind 6, CHILD_START**, uses the child PID as `id` and the existing
16-byte subscription/event layouts. It becomes readable whenever `start_status`
is no longer `-EAGAIN`. CHILD_START is **level-triggered and stays readable until
collection**; callers remove the subscription after its first event. An invalid or
collected child reports the same authority error as a child wait. Neither polling
nor querying collects a startup or terminal result. Hosts publish the atomic state
before incrementing the common wake sequence, so publication racing a poll scan or
its wait cannot be lost.

Poll subscription **kind 8, CHILD_STOPPED**, and **kind 9, CHILD_CONTINUED**, use the child PID
as `id` and become readable (non-consuming, level-triggered) while the child has an unconsumed
completed stop event or unconsumed continue event respectively, matching `waitid(..., WSTOPPED)`
and `waitid(..., WCONTINUED)`. Neither kind consumes the event; `waitid` consumes it.

Host adapters that compose a blocking wait can call
`ProcessABI.registerPoll(subscriptions)` with readonly `{ kind, id }` pairs. It
returns `{ wake, covered, dispose }`: `wake` is the process common word when one
exists, `covered` is conservative and remains false for any source without an
accepted common-wake route, and `dispose()` releases registrations in reverse order
exactly once. Invalid kinds or IDs are rejected at this boundary. A registration
failure unwinds earlier registrations before rethrowing. This wrapper does not alter
`poll` readiness, publication, CHILD_START handling or the existing 10 ms fallback
for uncovered sources.

### Zero-time read observation

`runtime_proc.poll` with timeout 0 scans once without waiting. Kind 0 observes
regular files as ready, including write-only files and files with pending I/O or
a contended shared offset. The observation neither acquires that offset nor
starts filesystem I/O. The actual read still enforces descriptor rights and may
return `EAGAIN`. Positive and indefinite polls retain their I/O-completion wait.
Null is ready. A pipe reader is ready with data or no writers; a pipe writer is
read-ready only when no readers remain. A pending signal returns zero events
without consuming the signal or input.

### Host executable-entry boundary

The browser bootstrap validates module exports (`_start` and exported memory for
non-group modules) before instantiation, constructs `WebAssembly.Instance`, runs
`executor.instantiated`, and initializes Waffle's WASI memory views. It
atomically commits entry immediately before the first guest Wasm instruction
runs — at the start of a rewritten Wasm start section, before the first linked
core stage or reservation allocator call, or directly before `_start` when no
earlier guest code runs — with no fallible host setup between commitment and
guest entry, and parks there if a job-stop signal is already active. A trap or
invalid allocator result after entry commitment is a post-start execution
failure rather than `start-failed`. A Wasm start section that calls `proc_exit`
before `_start` retains its real exit code.

Custom supervisor executors call `ProcessContext.started()` at this boundary;
worker clients call `WorkerProcessClient.started()`. Both publish readiness after
committing the shared outcome bit. Hosts with no callback inside their entry API
commit at the last fallible point before entry: validate `_start` and memory and
finish host setup, then commit immediately before the entry call. For Node's WASI,
this means immediately before `wasi.start(instance)`; its internal memory setup has
already had its only failure condition (a missing memory export) checked.

A broker-launched Worker claims its bootstrap automatically. Every runtime-owned capability
record the bootstrap carries holds one claim word for that Worker image: the process
transport, the filesystem connection and the filesystem identity nested in the transport,
the pipe registry handle, inherited pipe, TTY, and synthetic `/etc` file tokens, and the
serialized outcome and its tagged diagnostic. The broker publishes user
spawn metadata unchanged. The first use of a capability claims the Worker image. This includes
constructing `WorkerProcessClient`,
`workerProcessPipeRegistry`, `installWorkerBindings`, the filesystem client or a
`FilesystemSection`, importing a descriptor with the filesystem identity or a synthetic
`/etc` file token, attaching the pipe registry or a pipe or TTY endpoint (including
importing an inherited token), or reviving the diagnostic or outcome (and so `started()` or
`markStarted()`). A sibling identity derived from a claimed identity carries its claim.
Custom workers need no extra call. Before the broker releases the peer of a port the
bootstrap carried, it retires an unclaimed image and terminates its Worker, because Firefox
never finishes terminating a Worker that handles a port whose peer already closed. Once
retired, those calls throw `SRCH` (the filesystem client and `FilesystemSection` throw
errno 11), so the Worker can begin no process, terminal, pipe or filesystem section. A
claimed image keeps the fenced stop.

The entry bit shares the terminal outcome's atomic word. Entry and a
pre-entry signal or startup failure arbitrate through that same CAS. A false
`started()`/`markStarted()` result means a terminal result prevented entry: the
host must not execute guest code. When a result was selected just before entry
committed, entry withdraws: one CAS publishes that result and clears the entry
bit, so the start status goes from started to the result and never reads
pending again. If the selecting claimant publishes first, its result keeps the
entry bit and reads as one that followed entry; start status still never reads
pending again. A selected exit code too wide for the selection keeps the entry
bit, since it is never a startup failure. Entry commitment is not a promise that the
first guest instruction beats a racing kill. A later host failure cannot become
START_FAILED after successful entry. `readOutcome` still returns no outcome for a
started-but-running process, and terminal claiming still chooses exactly one
immutable winner. Recycled record validity applies equally before and after entry.

`WorkerExecutor.instantiated` may return a promise. Bootstrap awaits it
inside the startup cleanup boundary before calling `wasi.launch`; a rejection,
`finish()` during arming, filesystem revocation or a terminal outcome observed
after arming prevents guest entry. The execution context exposes the already-created
`ProcessABI` as optional `process`, and the same context object is passed to
`run`; no second process ABI is created.

A Node-style caller can therefore emit `spawn` once it observes zero, or `error`
without `spawn` for startup failure, without waiting for output or exit (which
could deadlock a child waiting for stdin from the `spawn` handler).

## Jobs and signals

`runtime_proc.job_of(0)` returns the calling process's current job, using the
host-bound caller pid rather than a guest-provided identity. A positive pid queries
that process's job. Spawn selectors are unchanged: `0` creates a new foreground
job, `-1` creates a new background job, and a positive id joins that job. A Bun-like
guest obtains `job_of(0)` and explicitly joins it for ordinary children; a detached
child can select `0` to create an independently controlled job.

The owner and its controlling ancestors can wait for a whole job. The leader's
outcome survives individual child reap, and `wait_job` waits for every accepted
member's filesystem/descriptor safety fence before collecting the job, including
inherited descendants whose parent already exited. Job collection removes its
completed member records, including
orphaned grandchildren; individual child reaping does not discard the job outcome.

Signal numbers use Linux numbering: `1..31` and `34..64`; `32` and `33` are invalid.
Stop signals `19..22` (`SIGSTOP`, `SIGTSTP`, `SIGTTIN`, `SIGTTOU`) and `SIGCONT` (`18`) are
supported across process-owner logical processes. All `runtime_proc` errors, including `signal`
registration, use negative WASI errno: `-28` (`EINVAL`) for invalid numbers/dispositions (including
setting `SIGKILL` or `SIGSTOP` to ignore/handle) and `-58` (`ENOTSUP`) when `default_signal`
(or Phase 1 fork-child self `SIGSTOP`) cannot perform a stop action on an ownerless process or
a hidden Phase 1 fork child.
An executor without a signal adapter returns `-52` (`ENOSYS`), not a Linux errno.
`signal(0,0)` dequeues a handled signal; `signal(0,4)` checks fatal state without
consuming a delivery. Modes `0`, `1`, `2`, `3` select default, ignore, handler and
self-raise respectively. Mode `5` returns the current disposition (`0`, `1` or `2`) without
changing it, so a new image reads what it inherited across exec. `SIGKILL` and `SIGSTOP` cannot
be ignored or handled.

A `processKind: "thread"` member has its own memory and cannot share the leader's libc handler
table. Disposition writes through modes `0..2` fail with `-28` (`EINVAL`). Mode `5` reads the
leader's current class and reports `SIG_IGN` for an ignored signal and `SIG_DFL` otherwise,
including when the leader is gone. A catchable signal sent to the member's execution handle or
raised by the member is discarded. It never runs on the leader. The member can still be stopped
by `SIGSTOP` and killed by `SIGKILL`. A group continue resumes all stopped members.

A [shared-memory thread](#threaded-program-imports) can install a handler. In the threaded
sysroot, libc holds the action lock across claim, action copy, mask setup and any
`SA_RESETHAND` reset. It releases the lock before calling the handler. Installs and rollback
use the same lock.

### Logical process stop and continue

Job-control stop and continue state is owned per logical process by the process owner
(`proc/owner/stop.ts`) and coordinated with live execution rows via each row's shared `Int32`
`jobStop` control word, a stop acknowledgement word for each image, and a root-level doorbell
word. An image the owner launched acknowledges in its own park lane, so every thread of a process
answers for itself; a page-held command or embedder channel, which has no park lane, acknowledges
in the row's `jobStopAck`.

- `SIGSTOP` (19) cannot be caught, ignored, or blocked; it always requests a logical stop.
- `SIGTSTP` (20), `SIGTTIN` (21), and `SIGTTOU` (22) respect disposition and mask: ignored signals
  are discarded, caught signals set their pending bit for handler dispatch, blocked signals stay
  pending until unblocked or restored to default, and unblocked default signals request a logical
  stop.
- When a logical stop is requested, the owner writes a monotonically increasing odd token into
  `jobStop` for every live execution row of the logical process and wakes blocked workers (WASI
  `poll`/`sleep`, pipes, TTYs, shared-memory futex waits, and interrupt-rewritten Wasm loops,
  including pre-entry start sections and linked allocators). Each live member parks on `jobStop`
  while holding no kernel/VFS/pipe/TTY locks, acknowledges the token in its acknowledgement word,
  and rings the owner doorbell once. Only once every live member has parked (or physically
  stopped) does the owner mark the logical stop complete, publish the unconsumed `STOPPED` event
  to the parent's `waitid(..., WSTOPPED)` / `CHILD_STOPPED` poll, and emit `SIGCHLD`
  (`CLD_STOPPED`) unless the parent set `SA_NOCLDSTOP`.
- `SIGCONT` (18) cancels any pending stop signals (`19..22`) and any in-progress or completed
  logical stop, advances `jobStop` to the next even token, wakes all parked workers, and publishes
  an unconsumed `CONTINUED` event if the process had completed a stop (while also delivering
  `SIGCONT` to a registered handler if caught and unblocked).
- `SIGKILL` (and fatal unblocked signals on continue or teardown) always wins over a parked stop:
  workers exit the stop park immediately once a fatal outcome is selected.

`runtime_proc.kill(pid, 0)` and `runtime_proc.kill_job(job, 0)` perform the POSIX
null-signal probe on execution handles and job IDs: they validate the signal number
first, check target existence and caller permission, deliver nothing, and cause no
side effects (no pending-signal change, no wake, no revocation, no sealed-job
collection assistance, no access retirement, and no host signal message). Signal
validation runs before lookup and permission checks, so invalid signal numbers
fail with `-28` (`EINVAL`) regardless of target authority.
For signal `0`, an existing target in the caller's table or directory that the caller
may signal (itself or a descendant, or an owned job) returns `0`; an existing visible
target outside the caller's ancestry returns `-63` (`EPERM`); and a missing, invalid,
foreign-root, sealed, or already collected target returns `-71` (`ESRCH`). A zombie
process (exited but not yet collected) still exists in the process table until
collected, so probing it returns `0` when permitted or `-63` (`EPERM`) otherwise, and
`-71` (`ESRCH`) once collected. This matches Linux (`kill_pid_info` /
`group_send_sig_info`), FreeBSD (`kern_kill` via `pfind_any`), and gVisor (`TaskWithID`
retaining `TaskExitZombie` until reaped), and matches Waffle's process-table lifecycle
and non-zero signal handling.

`runtime_proc.probe_process(pid: i32) -> i32` performs the same read-only null-signal
probe by logical process PID `P` (the value returned by `process_id` and
`parent_process_id`) rather than execution handle `E`. It checks every live or
uncollected zombie execution record in the caller's table or directory whose logical
PID equals `pid`: it returns `0` if any matching member is the caller or a descendant
in its execution ancestry, `-63` (`EPERM`) if at least one matching member exists but
none is controlled by the caller, and `-71` (`ESRCH`) if no matching member exists, if
the caller has exited, or if `pid` is non-positive. Private thread execution handles
are not logical PIDs and therefore answer `-71` (`ESRCH`). `runtime_proc.signal(0, 1|2|3)`
and `runtime_proc.default_signal(0)` continue to return `-28` (`EINVAL`). Every
non-zero signal keeps its existing rules.

### Signal mask

Each thread has a signal mask, and the main image's mask is the process mask: it decides which
catchable signals the process takes.
`runtime_proc.signal_mask(how: i32, set: u32, old: u32) -> i32` changes the caller's mask like
`pthread_sigmask`: `how` is `0` (block), `1` (unblock) or `2` (set), optionally ORed
with `0x100` (`NO_DISPATCH`, used by libc's dispatch prelude to defer synchronous host dispatch
to the host's iterative drain loop). `set` and
`old` point at 64-bit little-endian sets where bit `n - 1` is signal `n`, and the previous
mask is stored at `old` when it is not `0`. A `set` of `0` only reads the mask, whatever
`how` is; otherwise an unknown `how` returns `-28` (`EINVAL`). Bits for invalid signal
numbers are ignored. `SIGKILL` and `SIGSTOP` can never be blocked, and asking for them is
not an error. When `set` is non-zero and `NO_DISPATCH` is clear, unblocking a deliverable
handled signal dispatches it synchronously via `__waffle_signal_dispatch` before returning
(unless a Phase 1 fork landing is pending). `runtime_proc.signal_pending(set: u32) -> i32` stores the signals that are
blocked and pending. Both return `0` or a negative WASI errno. Only the main image changes
the process mask.

A shared secondary of a process row (a thread of a [threaded program](#threaded-program-imports)
whose process was not spawned with `processKind: "thread"`) has its own mask. The process owner
keeps it with the thread's image and drops it when the image retires. It starts as the mask of
the thread that called `thread-spawn` at that call: the process mask when the main image creates
the thread, or the creating thread's own mask when another such secondary does. After that only
the thread itself changes it, and no other thread's change reaches it. `signal_mask` reads and
changes it with the rules above: `SIGKILL` and `SIGSTOP` are never blocked, an unknown `how` with
a non-zero `set` returns `-28` (`EINVAL`), a `set` of `0` only reads, and `old` receives the
thread's previous mask. The owner serves these calls by checking that the thread's image is
current and its process alive, then reading or changing only the thread's mask. They never
close another process's caller-fatal job or wait for a fatal-signal acknowledgement, so another
process's pending cleanup cannot hold them up. Waffle's libc does not block signals
around `thread-spawn`, so a new thread starts with its creator's application mask, as on Linux. A
libc that blocks signals while it creates a thread must restore the saved mask in the new thread,
as musl does.

A secondary's mask never changes which signals the process takes or which thread takes them.
Only the main image claims or waits for a catchable signal, so a signal blocked by the process
mask stays pending for the main image whatever a secondary's mask holds, and unblocking a
signal in a secondary dispatches nothing. A secondary's `signal_pending` reports the process's
blocked pending signals. A secondary's write to a pipe with no reader returns `EPIPE` without
raising `SIGPIPE`, and terminal background checks treat a secondary as blocking `SIGTTIN` and
`SIGTTOU`, whatever its mask holds. A child's starting mask follows the order under
[`runtime_proc.spawn`](#process-image-replacement).

An own-memory member has no mask of its own, and neither does a shared secondary that a member
creates. Both always report every catchable signal blocked: blocking more succeeds and trying to
unblock one returns `-28` (`EINVAL`). Neither has pending catchable signals.
An executor without a runtime process links both calls and they return `-52`
(`ENOSYS`), as `signal` does.

`runtime_proc.signal(0, 6)` (`CRITICAL_ENTER`), `runtime_proc.signal(0, 7)` (`CRITICAL_EXIT`),
and `runtime_proc.signal(0, 8)` (`CRITICAL_EXIT_DISPATCH`) bracket cooperating libc `sigaction`
updates and buffered multi-iovec socket wrappers against rewriter-checkpoint and host-import
signal dispatch. Mode `8` decrements `criticalDepth`, drains deferred signals once the outer
critical section exits, and returns `1` iff an interruption deferred inside that critical
section qualifies for restart under the host's canonical restart class (`0` otherwise).
`runtime_proc.signal(SIGCHLD, mode)` validates and accepts `SA_NOCLDSTOP` (`0x100`) and
`SA_NOCLDWAIT` (`0x200`) flag bits on disposition modes `0..2` (rejecting them on other signals
or `RAISE` with `-EINVAL`); libc preserves those flags across `sigaction` queries and `SA_RESETHAND`
resets, while host-side child-stop suppression and `SA_NOCLDWAIT` auto-reap enforcement land with
`runtime_proc.waitid`. `runtime_proc.signal(0, 4)` (`CHECK_FATAL`) is permitted while a Phase 1
fork landing is pending and returns `+1` in that state (still unwinding immediately on physical
kill).

`runtime_proc.signal(SIGABRT, 9)` (`ABORT`, libc `RP_SIGNAL_ABORT`) terminates the whole process
by `SIGABRT` without reading the signal's handler, disposition or mask: an installed handler, an
ignored disposition or a blocked `SIGABRT` does not stop it. It claims the process exit before
any descriptor, lock or watch is released, so a concurrent `exec` or thread start in the same
process loses, and it does not return. The one exception is a Phase 1 fork child: there `ABORT`
commits the simulated child's exit by `SIGABRT` and returns `+1`, the pending-landing indicator,
so the parent's `fork_restore()` runs as after any other child-mode terminal trigger. Any other
signal with mode `9` returns `-28` (`EINVAL`).
libc's `abort()` is `runtime_proc.signal(SIGABRT, 3)` (`RAISE`), which runs an installed handler
only when `SIGABRT` is deliverable (not blocked or ignored), then `ABORT`, which ends the process
whenever the raise returns. It blocks nothing and writes no `sigaction` state, and neither a
handler that returns nor a blocked `SIGABRT` keeps the process alive, matching POSIX and Linux.

`runtime_proc.claim_signal(info_ptr: u32) -> i32` and `sigsuspend` reject secondary threads
and own-memory members with `-28` (`EINVAL`). On the main image, `claim_signal` validates
a 24-byte `waffle_raw_siginfo` output span (`code`, `pid`, `status`,
`val_lo`, `val_hi`, `overrun`) before consuming any signal, checks job-stop and fatal outcomes,
claims the lowest deliverable handled signal (returning `0` if none is deliverable or a Phase 1
fork landing is pending), writes the coherent metadata record, and returns the claimed signal
number. Standard deliveries write `code = SI_USER` (`0`) or `CLD_*` (`SIGCHLD` child metadata).
POSIX timer notifications write `code = SI_TIMER` (`-2`), `pid = timer_id`, `status = 0`,
`val_lo`/`val_hi` from `sigev_value` (or `timer_id` when created with `WAFFLE_TIMER_DEFAULT_SIVAL`),
and `overrun` (clamped at `DELAYTIMER_MAX`, or `0` for an orphaned pre-rearm delivery).

`runtime_proc.sigsuspend(mask_ptr: u32, mask_len: u32) -> i32` implements `pause()` when
`mask_len === 0` and `sigsuspend()` when `mask_len === 8` (rejecting other lengths with
`-28` `EINVAL`). When `mask_len === 8`, it atomically replaces the process signal mask
(preserving `SIGKILL`/`SIGSTOP` unblocked), parks on the thread park word across job-stop
and continue until a handled signal runs (or a guest without `__waffle_signal_dispatch`
observes a pending signal), restores the previous mask on normal return (never on Wasm
exception unwind such as `longjmp`/`siglongjmp`), dispatches any newly unblocked signals,
and returns `-27` (`EINTR`).

### Host-driven signal dispatch and syscall restart

If a guest exports `__waffle_signal_dispatch() -> i32`, the worker bootstrap captures it once
after instantiation before `_start()` runs. The host invokes it iteratively across four
delivery points:

1. Interrupted blocking imports (`Wasi` `fd_read`/`fd_write`/`fd_pread`/`fd_pwrite`/`poll_oneoff`,
   `runtime_fs.fd_flock`/`fd_lock`, `runtime_proc.read`/`write`/`tty_ioctl`/`wait_job(0)`/`poll`,
   owner-backed `runtime_proc.exec_access`, `runtime_proc.spawn` unclaimed cancellation, and
   `runtime_net.connect`/`accept4`/`recv`/`send`), plus post-effect delivery after committed
   results (bypassed during pending Phase 1 fork landings and by `wait_job(CLEANUP)`).
2. Rewriter checkpoints (`runtime_proc.__waffle_fatal`) whenever `criticalDepth === 0` and no
   fork landing is pending.
3. Synchronous unmasking via `signal_mask` (without `NO_DISPATCH`) and self-targeting
   `signal(..., RAISE)`, `kill`, `kill_job`, and `kill_group`.
4. `runtime_proc.sigsuspend` / `pause`.

`__waffle_signal_dispatch()` returns bit `1` (`RAN`) when a user handler ran and bit `2`
(`SA_RESTART`) when that handler carried `SA_RESTART`. Restartable imports (`SYS` — including
blocking child-only `runtime_proc.poll` calls with `timeout = -1` and only
`CHILD_EXIT`/`CHILD_STOP`/`CHILD_CONTINUE` subscriptions used by `waitpid`) restart when every
executed handler set `SA_RESTART`; non-restartable imports (`NOHAND`: `poll_oneoff`, generic or
timed `runtime_proc.poll`, `connect`, and timed sockets) return `EINTR` (or `0` for
`runtime_proc.poll`) whenever any handler ran. Raw Wasm guests that do not export
`__waffle_signal_dispatch` receive immediate `EINTR` (or `0` for `runtime_proc.poll`) with the
signal left pending for explicit `interrupted()` / `claim_signal()` polling.

Each signal's cell holds its disposition, a pending bit and a blocked bit, so every
transition below is one compare-and-swap of one cell:

- A signal sent while blocked becomes pending whatever its disposition, as on Linux, and
  neither wakes the process nor ends it. Repeated sends while it is pending coalesce.
- Changing a disposition to ignore discards the pending delivery, even while blocked.
  Restoring the default discards it when that default ignores the signal (`SIGCHLD`,
  `SIGCONT`, `SIGURG`, `SIGWINCH`) and keeps it when the default terminates. Changing
  between a handler and a terminating default keeps it.
- Unblocking a pending handled signal makes it deliverable; `signal(0, 0)` dequeues it.
  Waffle's libc runs its handler before `sigprocmask` returns.
- A terminating default ends the process only when one observation of the cell shows the
  default disposition, the pending bit and no blocked bit. That same compare-and-swap
  consumes the pending bit, so one delivery claims at most one outcome. Every path takes
  it: a send, a disposition change, a mask change and the exec reset. A sender that saw a
  claimable cell claims nothing if the cell changed before its compare-and-swap; it
  retries against the new cell. The caller whose change unblocks it, or whose `signal`
  call restores the default, ends there.
- Only two paths end a process outside this rule, and both are forced exits rather than
  deliveries: `SIGKILL`, which no disposition or mask can stop, and the explicit
  `default_signal` import, with which a process applies a signal's default action to
  itself.

A spawned child starts with nothing pending. Its mask follows the order under
[`runtime_proc.spawn`](#process-image-replacement), and its dispositions follow the rules there.

### Kernel-internal waits are killable only

Some imports wait on the kernel's own state, not on the operation the guest asked for. The main
case is the descriptor lookup that runs before a filesystem lane's attach is acknowledged. Every
import that takes a descriptor runs that lookup first, including `fd_read`, `fd_write`,
`fd_close`, `fd_seek`, `fd_filestat_get`, the directory of `path_open`, and the descriptor
snapshot of `runtime_proc.spawn` and `runtime_proc.exec`.

These waits are killable only:

- A signal whose action ends the process unwinds the wait, and the process ends.
- A job-control stop parks the wait until `SIGCONT`.
- A caught or ignored signal does not interrupt it. The signal stays pending, and the host
  dispatches it at the guest's next delivery point after the wait ends.

No import returns `EINTR` for such a wait, and none restarts because of one. POSIX never
lets these calls fail with `EINTR`, and the wait always ends when the kernel acknowledges the
attach or the owner is lost. Linux waits on internal kernel state the same way, with
`TASK_KILLABLE` primitives such as `mutex_lock_killable`, and gVisor's internal waits likewise
ignore catchable signals. Only the lookup phase is killable only: once the lookup returns, a
blocking operation the guest asked for, such as a `fd_read` on an empty pipe, a blocking
`fd_lock`, or a `path_open` of a FIFO that waits for its other side, keeps the dispatch and restart
rules above.

### Process timers and interruptible sleep

Process timers are serialized on ProcessOwner per logical process, using JS timeout handles
bounded to `0x7fffffff` ms per leg (chunking longer deadlines without 32-bit overflow) and
guarded by `armGen`/`execGen` tokens. On `exec`, all POSIX timers created by `timer_create` are
deleted and their pending timer bits cleared before signal reset; an armed `ITIMER_REAL`
survives `exec` with its absolute deadline and interval intact (delivering `SIGALRM` immediately
after signal reset if overdue). Process exit, fatal signal termination, root release, and owner
stop cancel every active timer handle.

- `runtime_proc.itimer_get(which: i32, out_ptr: u32) -> i32` and
  `runtime_proc.itimer_set(which: i32, new_ptr: u32, old_ptr: u32) -> i32`: read or arm/disarm
  `ITIMER_REAL` (`0`), writing/reading a 32-byte little-endian `waffle_raw_itimerval`
  (`interval_sec: i64`, `interval_usec: i64`, `value_sec: i64`, `value_usec: i64`). `ITIMER_VIRTUAL`
  (`1`) and `ITIMER_PROF` (`2`) return `-ENOTSUP`; other values return `-EINVAL`. `ITIMER_REAL`
  expiry delivers ordinary `SIGALRM`. Once the deadline passes, an armed timer reads 1 µs until
  ProcessOwner processes the expiration, as on Linux. After that, a one-shot timer reads 0 and a
  periodic one reads the time to its next deadline. Expiry follows ordinary signal rules: a blocked
  `SIGALRM` stays pending even when ignored, and an unblocked ignored one is discarded. In Phase 1
  fork child mode, `itimer_get` and disarming `itimer_set` report zero without touching parent
  timers; arming returns `-ENOSYS`.
- `runtime_proc.timer_create(clockid: i32, notify: i32, signo: i32, sival_lo: u32, sival_hi: u32, out_id_ptr: u32) -> i32`:
  creates a per-process POSIX timer (up to 64 active per logical process; `-EAGAIN` when full) on
  `CLOCK_REALTIME` (`0`) or `CLOCK_MONOTONIC` (`1`), writing a positive `i32` timer ID to
  `out_id_ptr`. `notify` accepts `SIGEV_SIGNAL` (`0`) and `SIGEV_NONE` (`1`) optionally ORed with
  `WAFFLE_TIMER_DEFAULT_SIVAL` (`0x100`, setting `sival = timer_id` when `sigevent == NULL`);
  `SIGEV_THREAD` (`2`) and `SIGEV_THREAD_ID` (`4`) return `-ENOTSUP`; other modes return `-EINVAL`.
  In Phase 1 fork child mode, returns `-ENOSYS`.
- `runtime_proc.timer_settime(timer_id: i32, flags: i32, new_ptr: u32, old_ptr: u32) -> i32` and
  `runtime_proc.timer_gettime(timer_id: i32, out_ptr: u32) -> i32`: arm, disarm, or query a
  POSIX timer using a 32-byte `waffle_raw_itimerspec` (`interval_sec: i64`, `interval_nsec: i32`,
  4-byte pad, `value_sec: i64`, `value_nsec: i32`, 4-byte pad). Only `TIMER_ABSTIME` (`1`) is
  valid in `flags`. Relative arming uses ProcessOwner's clock; `TIMER_ABSTIME` on `CLOCK_MONOTONIC`
  aligns the guest Worker's monotonic origin against ProcessOwner. Past its deadline, a
  `SIGEV_SIGNAL` timer reads 1 ns until ProcessOwner processes the expiration, and a periodic
  `SIGEV_NONE` timer reads the time to its next period. Each timer queues at most one
  pending `SI_TIMER` notification; additional expirations before claim accumulate in the overrun
  counter (clamped to `DELAYTIMER_MAX`), while ignored or default-ignore dispositions reject
  notification without altering `overrunLast`. Timer-generated `SIGCONT` always resumes a stopped
  process immediately at expiration even when `SIGCONT` is blocked, ignored, or default. Rearming
  or disarming marks an already-queued notification orphaned (delivered with `overrun == 0`);
  `runtime_proc.timer_delete(timer_id: i32) -> i32` cancels the timer and removes any queued
  notification. `runtime_proc.timer_getoverrun(timer_id: i32) -> i32` returns the overrun count
  committed by the most recent delivered `SI_TIMER` for that timer. All four return `-EINVAL` in
  Phase 1 fork child mode or for unknown timer IDs.
- `runtime_proc.clock_nanosleep(clockid: i32, flags: i32, req_ptr: u32, rem_ptr: u32) -> i32`:
  interruptible POSIX sleep (`RestartClass.RESTARTBLOCK`, never auto-restarted by `SA_RESTART`)
  taking a 16-byte `waffle_raw_timespec` (`sec: i64`, `nsec: i32`, 4-byte pad). Supports
  `CLOCK_REALTIME` (`0`) and `CLOCK_MONOTONIC` (`1`), returning `-ENOTSUP` for CPU-time clocks
  (`2`, `3`) and `-EINVAL` for invalid clocks, flags other than `TIMER_ABSTIME` (`1`), or
  out-of-range timespecs. Relative sleeps hold one `CLOCK_MONOTONIC` deadline across spurious
  wakes and `SIGSTOP`/`SIGCONT` stops. When interrupted by a signal, relative sleeps snapshot the
  remaining time strictly before dispatching user handlers and write it to `rem_ptr` (if non-null)
  before returning `-EINTR`; `TIMER_ABSTIME` ignores `rem_ptr`.
Its cells are initialized once, when it is published; adoption by the supervisor takes them
as they are, so a signal sent to the child after publication stays pending.

Default actions terminate with a typed signal outcome except `SIGCHLD` (17),
`SIGCONT` (18), `SIGURG` (23) and `SIGWINCH` (28), which leave a running process alive.
Explicit handlers still receive these signals through the same pending-signal table.
Restoring default disposition discards pending delivery for a default-ignored
signal, but selects terminal default action for a pending terminating signal.
`default_signal` applies a signal's default action independently of registered handlers and of
the mask, outside the cell rule above: terminating defaults force a terminal signal outcome,
stop defaults (`19..22`) request a forced logical stop through the process owner (still
honoring POSIX orphan suppression for catchable stops `20..22`, and returning `-58` `ENOTSUP`
on ownerless processes or Phase 1 fork children), and ignored defaults return zero without
revocation or terminal unwind.
An already-selected `SIGKILL` remains authoritative across all these paths.

### Stop polling

`Worker.terminate()` does not stop guest code that is running: Chromium lets it run about 2 s
more, and Safari (including iOS) never stops a Wasm loop that makes no host call. The host
therefore asks guests to stop through the process outcome, which they poll:

- What to poll: `runtime_proc.signal(0, 4)` (or the link loader's injected fatal checkpoint,
  which reads the same state). Poll it periodically while running guest code with no host
  calls, such as from a JavaScript engine's interrupt handler.
- What means stop: the call throws instead of returning `0` once the process outcome is
  `signaled`. It never consumes a handled signal, and it ignores the interrupt cell.
- The interrupt cell is not a stop flag. It is one Int32 word in the process's shared control
  block (`SignalTransport.interrupt` in `proc/signals.ts`, outside guest memory), so Wasm guest
  code cannot read it. A publisher stores the signal number there and notifies it, and a
  dequeue may clear it. Nonzero means only "something was published, look again": waits
  use it to wake, and an executor's JavaScript may read it, or `WorkerExecutor.interruptPending()`,
  to decide when to poll sooner. Only `signal(0, 4)` decides whether to stop.
- What the guest must do: let that throw unwind. Do not catch it or run more guest code. The
  worker thread then returns to its event loop and ends, which is what frees a memory group
  member's pages for reuse ([Memory groups](memory-groups.md#exit-proof)).
- What the host guarantees: before the broker terminates a single-threaded process's worker
  (kill, runtime disposal, a failed or abandoned launch, or any other physical stop), it selects `SIGKILL` as
  the outcome if none is selected yet, so `signal(0, 4)` throws before `terminate()`. It does so
  at the start of the stop, before the process's filesystem is revoked, so a stopped guest
  reports `SIGKILL` (status 137) rather than exit 1 from the revocation. An outcome
  selected earlier stays (an exit code is not rewritten), and every host call also throws once
  any outcome is selected. A guest that already returned 0 but is still flushing its exit
  output when the stop comes reports 137, as on Linux when a process is killed during its
  exit-time flush: that output was not all delivered. Exec replacement is the exception: the
  old image is stopped inside its exec call, which never returns into guest code once the
  replacement is committed.
- A threaded (wasi-threads) process stops each thread's Worker the same way. Its shared memory
  stays charged until every one of those Workers has proven its exit.
- Then the broker waits, up to about a second, for the worker to report that its guest finished
  (its `exit`, `error`, `cleanup-error` or `observation-error` message, or a worker error), and
  only then calls `terminate()`. A
  polling guest reports within a few milliseconds, so `terminate()` lands on an idle worker. It
  does not wait when no guest code can be running: the guest never entered, already finished,
  or is a memory group member parked in its futex wait, which `SIGKILL` does not wake. The second
  is a hang cap, not a speed promise.
- A guest that never polls still gets `terminate()`, after that wait. On WebKit, `terminate()`
  landing while a guest is still running can crash the page (Playwright WebKit crashed it when a
  guest was returning from a loop of host import calls), so in that rare case the user may lose
  the tab. On WebKit, including iOS Safari, `terminate()` also never stops such a guest's Wasm
  loop: it keeps a CPU core busy until the tab closes.
- An external root embedder that terminates its own worker kills the process through the
  runtime first, or disposes the runtime, which selects `SIGKILL` for every process.

The interrupt cell is an advisory wake hint, not signal readiness. Process poll and
job wait consult the authoritative handled-pending table and fatal outcome without
consuming either. Preview1 polling uses the same readiness through the worker
bootstrap. A worker request with `runtimeProcess` uses its shared signal table. An
executor owning its own `interrupt`, `requestedSignal`, or `signal` adapter must
provide `WorkerExecutor.interruptPending(): boolean` when `runtimeProcess` is absent.
The callback checks handled-pending delivery and fatal outcome without dequeueing;
bootstrap rejects a missing callback before setup or execution, with owned-resource
cleanup and a startup diagnostic. A nonzero hint is never its substitute. A delayed publisher or rearm scan may leave a discarded hint behind;
it must not cause `EINTR` or an early process-poll return. Advisory waits snapshot
the observed word and rescan within 10 ms, including clock-only preview1 polling,
because a same-number publication can leave the hint unchanged.

## Process collection and reuse

Process and job identities are monotonically allocated, non-wrapping incarnations;
shared directory slots are recyclable storage, not identities. Captured process
and job controls carry their incarnation in the same atomic word as the value.
A late Worker cannot adopt a replacement's authority by retaining a shared view.
An outcome is selected only against its process-specific running sentinel, so a
late exit or signal cannot replace a successor's outcome.

`runtime_proc.waitid(idtype, id, options, out)` consumes (or, with `WNOWAIT`, peeks) one matching
direct child's terminal exit, stop, or continue event. With `WNOHANG`, if matching children exist
but none is ready yet (including while a child's resource/filesystem cleanup fence is pending), it
writes 20 zero bytes (`si_pid == 0`, `si_signo == 0`) and returns `0`. Success writes the 20-byte
little-endian `WaitIdResult` record and, for a consuming `WEXITED` wait, immediately completes
logical collection independently of its job. Its shared process slot becomes reusable after its
captured native consumers return. A subsequent wait, or a wait with no matching direct child
(including after all matching children auto-reap under `SIG_IGN` or `SA_NOCLDWAIT`), returns
`-ECHILD` (`-12`). Pipe-owner metadata has been released by the cleanup fence; a consuming wait
never retains it.
An exited but uncollected child remains a zombie and retains process capacity unless the parent
had `SIGCHLD` set to `SIG_IGN` or `SA_NOCLDWAIT` at exit confirmation, in which case the owner
retires the child directly on confirmation without publishing a zombie (`START_FAILED` children
never auto-reap so `posix_spawn` can observe and reap them).
A zombie keeps only its identity and exit status: its descriptors close at exit, and the
host drops its spawn's transferred descriptors (and the pipe buffers they pin) once its
Worker has physically stopped, without waiting for the parent's wait or the end of its job.
Choosing an outcome alone is not proof that a Worker's resources are safe to release.
Shared collectibility is published before host exit observers and waiters see the
result. A consuming host wait does not await native termination; pending native
returns can temporarily retain process capacity. See [Process execution observation](process-observation.md).

Poll kind 2 observes a child's readiness through
`ProcessService.childExited(parentPid, pid): boolean`; it never consumes the exit
or releases capacity. Repeated readiness polls leave exactly one successful `waitid`
available. The host-side observation throws ECHILD for a collected or non-child
PID (guest poll returns `-12`). Host `wait` is consuming too; `waitForExit` remains
an asynchronous observation, and explicit host `reap` also consumes a child.

`runtime_proc.release_start_status(pid)` releases an admission-reserved startup receipt created
when a spawn request passed `"observeStart": true`. `start_status(pid)` reads the child's live
outcome word while present and falls back to the owner-retained receipt after auto-reap or
collection until the parent calls `release_start_status(pid)`, calls `exec`, or exits.

`wait_job` consumes a completed job and releases its remaining shared process
slots. Host records are reconciled by subsequent broker receipts, pumping, or host
child access; physical host-map cleanup is not synchronous with a Worker's consuming
return. The shared consuming claim is authoritative across host and Worker adapters:
a host wait, reap or child observation rejects an already-collected shared child even
before its Worker receipt arrives.
Its nonblocking form reports pending until every live member and its cleanup
fence has settled. Job-empty polling is observational. A job keeps its
leader's typed outcome independently of the leader's process row, and completed
members do not remain in its live membership. Shared job collection is helpable
if a collector stops; host cleanup also reconciles the shared state without
requiring a final Worker notification. An unconsumed completed job deliberately
retains its job row and cached outcome until its consuming wait.

`wait_job(job, flags, out)` writes the 8-byte `WaitResult`;
flags `1` is nonblocking and `0` blocks. Collecting every direct child with `waitid`
does **not** consume its job: `wait_job(job, 1, out)` returns `-EAGAIN` while any
descendant member or its cleanup fence remains pending, then succeeds using the
cached leader outcome after all members finish. A failed leader returns START_FAILED
even after its individual wait and process-slot recycling; a failed nonleader is
reported by its individual wait and never replaces the leader result. Only consuming
`wait_job` itself
makes a repeat return `-ECHILD`. Unknown job IDs return `-ESRCH` (`-71`). Spawn
selectors are unchanged: `0` and `-1` create foreground/background jobs, and a
positive selector joins an existing live job.

### Caller-owned independent jobs

Spawn JSON accepts optional `jobLifetime: "caller-fatal" | "independent"` only
with a new-job selector (`0` or `-1`). Omission means `independent`; existing
foreground/background and detached-job behavior is unchanged. Unknown values,
null, and specifying a lifetime with a positive join selector return `-EINVAL`
before reservation. Joins inherit the existing job's policy. The authenticated
spawning process supplies the immutable lifetime owner; no JSON owner PID is used.

When that owner's immutable outcome is `signaled`, the host seals its caller-fatal
jobs, selects SIGKILL for their remaining members, and closes nested owned jobs.
Independent jobs and unrelated siblings survive. Ordinary exit (including status 137) and startup failure disarm the relation without killing children. Original
owner identity is separate from the mutable control ancestry used for wait authority.

The host releases owner descriptors before awaiting child cleanup. Owner completion
is withheld until owned members pass their existing filesystem/adapter fences,
their physical stops (including late acquired launch handles) settle, and their
jobs are collected through the existing incarnation-tagged consuming claims.
Queued accepted spawns are included; cleanup never blocks their admission queue.
Fence or physical-stop failure stays unconfirmed and diagnostic. No timeout,
guest Drop, second collector, or replacement child outcome completes this barrier.

### Process-tree labels (`cgroup`)

Spawn JSON accepts an optional `cgroup` string of 1 to 256 UTF-16 units; other values
return `-EINVAL`. The label is fixed when the process is reserved and inherited by
every descendant, whatever job it selects: joined, background (`-1`) and new foreground
(`0`) jobs alike, worker-spawned children included. Exec keeps it, and exec JSON that
names `cgroup` returns `-EINVAL`. Only a process with no label may choose one for a new
child process. A labelled process may repeat its own label or omit it, and a thread
(`processKind: "thread"`) always shares its process's label; any other value returns
`-EPERM` (`-63`), so no descendant can leave the tree. Only an own `cgroup` field counts;
an inherited property neither sets a label nor rejects exec. There is no call that changes
a running process's label.

`ProcessLifecycle.cgroup` exposes the label to the embedder. A network helper created
with that lifecycle as `owner` reports it on its listeners:
`getListenerSnapshot()` returns `{ kind: "process", pid, job, cgroup }`, with `cgroup`
absent for an unlabelled owner.

### Signal-preserving cleanup wait

`wait_job(job, 2, out)` is **CLEANUP**. It preserves pending handled signals while
waiting for both safe resource confirmation and physical retirement, then writes
the same typed eight-byte leader result and consumes the job. A prior individual
child wait is optional. Flags `0` and `1` keep their existing semantics; `3` and
other flags are invalid. CLEANUP does not send a signal: a live caller first kills
the job if cancellation is required, then makes one cleanup wait.

CLEANUP registers existing job/directory and caller-revocation notifications before
scanning readiness and waits on their shared sequence without timer retries. A
handled pending signal is neither consumed nor re-emitted. A fatal caller outcome
uses the existing process-signal unwind; host lifetime cleanup continues after the
guest can no longer run. The full output span is validated before collection and
reacquired after callbacks or memory growth. Caller/job authority is unchanged;
waiting on the caller's own member job returns `-EINVAL`. Hosts without a proven
notification route return `-ENOTSUP` (`-58`). Failed physical retirement returns
`-EIO` (`-29`) without consuming the job or fabricating its leader outcome.

`ProcessService.jobCleanupReady(callerPid, job)` supplies the nonblocking predicate.
Shared job rows carry lifetime and physical-retirement state in the existing
directory, with current readers and writers using the same layout. Native hosts
use `registerJobCleanupWake` and caller revocation alongside the existing wake;
ordinary job/poll wake behavior is unchanged.

Host adapters can provide `SupervisorOptions.retire(pid)` to join physical
controller cleanup when loading or launch fails before returning a process handle.
During whole-runtime disposal the existing broker first fences all consumers,
starts their captured handle stops, and then settles controller stops. Handle-only
completion is separate from final retirement so a parent's owned-child barrier
cannot form a shutdown cycle. Coordination hooks remain on the owning supervisor;
they are omitted from the borrowed `RuntimeSupervisor` capability.

An externally executed `createRoot`/adopted root has no supervisor-owned launch
handle to certify physical termination. CLEANUP on a job containing such a root
returns `-ENOTSUP`; ordinary waits are unchanged. External roots cannot join a
caller-fatal job through root adoption. They can own one: an adopted runtime root
(a shell or Bun page root) spawns `caller-fatal` children and waits with CLEANUP.
Spawned child reservations, including worker-transport children, carry the tracked
launch/stop lifetime for this contract.

Host control fields in `ProcessContext`, `SignalTransport`, `SpawnReservation`
and `ProcessABIOptions.wait` use `ControlCells` (`Int32Array | TaggedCells`). Outcome
fields use `OutcomeWord` (`BigInt64Array | OutcomeCell`). Import `ControlCells`,
`TaggedCells` and the `controlLoad`/`controlStore`/other control helpers from
`@waffle-os/runtime/adapter/host`; they accept both standalone and tagged words. `claimOutcome` and
`readOutcome` accept that union, so consumers must use those helpers rather than
raw atomics on outcome fields. `AdmittedSpawnReservation` also carries the published row's
`rootPid` and optional `controlParent`; `SharedJobIdentity` carries optional `controlParent`.
Cells are local class instances, not worker messages. Use `serializeOutcome` /
`reviveOutcome` and `serializeTaggedCells` /
`reviveTaggedCells` from `@waffle-os/runtime/adapter/node` for Node transports when carrying them in `postMessage`,
`workerData`, or a `MessagePort`. Transfers contain only shared memory and captured
identity data; receiving code rebuilds the class and checks the shared lifecycle
word, never adopts a recycled row's current identity. A job outcome's lifecycle id
is its job id, independently of the leader pid used by its running sentinel.
`WorkerProcessTransport` already carries a cloneable directory handle; obtain its
local cells with `workerProcessState` rather than embedding that returned state in
its payload. The browser broker serializes its explicit outcome before posting.
Captured stale tagged controls/outcomes throw `ProcessError(SRCH = 71)` and cannot
read or change the next occupant of the recycled slot. These are matching-package
host contracts, not version-negotiation paths.

Parent retirement collects completed children and forwards live descendants'
controlling ancestry, preserving permitted signal and wait authority through
compressed control-parent links. Immutable root ownership separately retains the
controller, output, and shutdown lifetime after intermediate controllers disappear;
it does not grant arbitrary ancestors signal authority while a direct owner lives.

Pipe publication owners are enrolled before descriptor export under the spawn
admission fence. Owner collection freezes old cursors and releases owner metadata;
a delayed Worker cannot reenroll a collected identity. Cursor cells themselves
are not reused: retained endpoint views have no cursor-incarnation field, and the
separate cursor arena defaults to 1,048,576 cells (16 MiB), with an explicit maximum up to 16,777,216 cells. Slot reuse never recycles these cells.

## Runtime-authored error diagnostics

After an executor fails, the runtime writes its diagnostic to the inherited stderr
before closing descriptors and acknowledging completion. Unlike a live program's
blocking writes, this drain uses only immediate `tryWrite` stream operations. Short
writes preserve byte order; `EAGAIN` yields to the event loop. Every positive write
resets a five-second no-progress deadline, so a reader that keeps draining receives
the complete diagnostic even when delivery takes longer than five seconds overall.
The post-entry worker uses the `drainDiagnostic` helper and
`DIAGNOSTIC_STALL_TIMEOUT_MS` constant, publicly available from
`@waffle-os/runtime/adapter/worker` and `@waffle-os/runtime/adapter/node` without loading browser globals.
Redirected regular-file stderr uses the same bounded policy: acquire its shared offset
lock without waiting and use `tryWrite` / `tryAppend` filesystem operations, yielding
on `EAGAIN` rather than waiting for the offset lock.
The execution failure claims its terminal outcome before delivery begins; signals
arriving during backpressure cannot replace that outcome. Only the synchronous
runtime-owned diagnostic write can use the still-owned stderr after that claim,
and revocation still retires its authority.

If the reader is closed, the stream lacks immediate writes, the process is revoked,
or no bytes can be written for five seconds, delivery stops and the unwritten tail
is discarded. The failure records its error and unwritten byte count on the
host diagnostic/cleanup path; descriptor and filesystem teardown still run and the
original terminal outcome is published. A stalled stderr reader must not retain a
dead child forever. This bounded policy applies only to runtime-authored diagnostics,
not to ordinary guest I/O or application-selected blocking pipe semantics.

## Mixed notification waits

The browser broker shares a notification Worker among guests that use the same worker source.
The helper starts on the first connection and stops when the last connection closes.
The runtime supplies a default helper for its built-in Preview 1 launcher. A custom launcher
can attach a helper through `workers.notification` on the runtime or `notificationWorker` on
`BrowserProcessBroker.launchWorker()`. Both Workers require shared memory. The guest
Worker's lifetime observer also needs `Atomics.waitAsync`; the helper uses only blocking
waits in its own child Workers. The guest remains free to block synchronously.

`bootstrap()` supplies `context.notifications: NotificationWaitScope | undefined`
and `context.signal: AbortSignal`. Arm the scope in the awaited `instantiated`
hook, before guest entry. Pass the guest's `NetHost`, `ProcessABI` and current
process poll subscriptions to `await notifications.arm({ network, process,
subscriptions })`. An arm failure prevents entry and disposes the scope.
External revocation cancels an unresolved arm without waiting for the helper to
reply. The signal also aborts on ordinary bootstrap completion.

The returned `NotificationWaitSet` has these operations:

```ts
sample(): NotificationSample;
wait(observed: NotificationSample, deadline: number):
  "ok" | "not-equal" | "timed-out" | "closed";
setProcessSubscriptions(subscriptions: readonly PollSubscription[]): void;
dispose(): void;
```

Call `sample()` **before** reading readiness. If no operation is ready, call
`wait(sample, deadline)`. The sample contains both the common sequence and the
source generations, so a publication racing the readiness scan cannot be lost
while the relay is catching up. `deadline` is one absolute value in the host's
monotonic `performance.now()` domain, or `Infinity`. Keep that same deadline after
unrelated wakes. Treat wakes as hints and repeat the normal readiness reads.
The helper never drains a watch, reads a pipe or consumes network news.

The helper observes the actual filesystem watch word at `cells[3]`, network ring
GEN0 and process common wake. `NetHost.registerNotificationSink()` also forwards
host-local news synchronously and returns a detach function. Forwarding does not
clear `localNews`; `poll(0)` and normal network drains keep their existing behavior.
`NetHost.notification` alone covers GEN0, not local news.

The helper waits on those words only while the guest is parked. Before `wait()` blocks, it
stores a fresh park id in the connection state and sends it with the source values it
observed. It rechecks the sources after storing the id and clears the id when the blocking
call returns. Ids are never reused for a later wait. The helper publishes on the first
difference, or on a wake of a word still at its parked value, only by consuming the active id
with a compare-exchange. A retired park never publishes, and a failed claim means the guest
is running or a newer park is on its way, so the helper drops it. Source traffic while the guest runs costs the helper nothing, and a guest that
never blocks in `wait()` starts no blocking wait Workers. A malformed request fails that
guest's connection: the guest receives an error reply and the page fences its state.

Filesystem revocation and reap advance the watch word as well as notifying it, because they
can make a watch readable. A park taken before a revocation therefore differs by value, even
when the notify landed before the helper registered its wait.

`covered` is conservative. Process registration with `registerPoll(subscriptions,
"shared")` owns no guest-local release callbacks and covers only sources already
publishing to the process common word. Independent streams, terminal/resize
sources and CHILD_START remain uncovered. Their presence caps each wait at the
existing 10 ms fallback. Changing subscriptions recomputes coverage. Existing
`runtime_proc.poll` and ordinary local `registerPoll()` behavior are unchanged.

The broker installs external ownership before launch and revocation registration.
It fences the common state and removes the guest's connection from the helper on revoke,
startup failure and guest completion, and before physical guest termination. Removal settles
once the helper has dropped the connection, or once the helper Worker is terminated when that
was its last connection. One guest's malformed message fails only its own connection. Broker disposal joins
its physical stop operations before retiring ownership. On browsers,
`Worker.terminate()` has no exit-event promise; on hosts returning a termination
promise, disposal awaits it. No cleanup depends on running a guest closure after
termination. A local scope dispose detaches local news forwarding, rejects an
unresolved arm and wakes blocked waiters. Cleanup continues after release or send
errors. Repeated disposal does not repeat releases; a scope reports its retained
first cleanup error to the caller. Bootstrap includes that error in its cleanup
diagnostics.

Manual embeddings can use `createNotificationBridge(workerUrl)` from
`@waffle-os/runtime/adapter/host`, transfer its `connection.port` with the
connection to the guest. In the guest, import `NotificationWaitScope` from
`@waffle-os/runtime/adapter/worker` and construct it with `(connection, fs)`.
The external owner must call and await `bridge.dispose()` before terminating the
guest or releasing its resources. The broker performs that ownership work for
its launched Workers.

## Memory group imports

`runtime_shm` exists only for a member of a [memory group](memory-groups.md). Addresses are
guest addresses in the shared group memory. Every import returns a negative WASI errno on failure:
`-EAGAIN` (`-6`) for a full metadata table, `-EBADF` (`-8`) for an unknown or unowned handle or pin,
`-EINVAL` (`-28`), `-ENOMEM` (`-48`) when the page budget or group address space is exhausted, and
`-ESRCH` (`-71`) for a target that is not a live member. Output records are little-endian u32.

```text
group_grow(pages) -> old page index of a fresh member-owned chunk
shm_create(len, align, out{handle, addr}) -> 0        caller holds the zeroed region
shm_attach(handle, out{addr}) -> 0                    +1 hold for the caller
shm_detach(handle) -> 0                               -1 hold
shm_pin(handle, out{pin}) -> 0                        caller must hold; pin owned by caller
shm_route(pin, pid) -> 0                              owner hands the delivery to member pid
shm_route_group(pin: u32) -> i32                      owner hands the same pin to its group; 0 on success
shm_accept(pin, out{handle, addr, len}) -> 0          owner only: +1 hold, pin consumed
shm_unpin(pin) -> 0                                   member owner, or any launched member for a group pin
shm_publish(kind, primary, companion, meta, out{token}) -> 0   caller holds both regions
shm_publication_open(token, kind, out{primary, primary_addr, primary_len,
                     companion, companion_addr, companion_len, meta}) -> 0   +1 hold per region
shm_withdraw(token) -> 0                              publishing incarnation only, once
futex_wait32(addr, expected: i32, timeout_ns: i64) -> 0 ok, 1 not-equal, 2 timed-out
futex_wait64(addr, expected: i64, timeout_ns: i64) -> same
futex_wake(addr, count) -> number woken (sync waiters, then watches in registration order)
futex_watch(addr, expected: i32, out{id}) -> 0
futex_unwatch(id) -> 0
parallelism() -> the group's reported parallelism
```

`group_grow(n)` grants exactly `n` pages without speculative leases. A one-page call adds at
most 64 KiB to the owner's backing charge, or zero when reusing a free range. Granted heap
pages remain owned until the member physically stops; free backing stays charged until the
group ends. Fixed backing is reserved separately at group creation. See
[heap acquisition and retention](memory-groups.md#heap-acquisition-and-retention) for the
profile's bounds and their limits.

`group_grow` chunks need not be contiguous with earlier ones. A negative `timeout_ns` waits
forever; `count` `0xffffffff` wakes every waiter. Waits must be 4- or 8-byte aligned.
Both widths wait natively on the guest address. Raw JavaScript `Atomics.notify` and Wasm
`memory.atomic.notify` interoperate with them; `futex_wake` also wakes raw waiters.

After every admitted agent has had native termination attempted, with no reserved member
or earlier unresolved admission, the owner irreversibly seals the group to new members.
Only then it closes each current or retired incarnation's private wait record and notifies
every waiter on each recorded pending address. A raw non-member waiter on that same cell may
receive a teardown-only spurious `ok`; callers must recheck their condition. Normal operation
and stopping one member with live siblings add no wakes or deadline changes. On WebKit,
an individually terminated worker can stay parked until a normal notify reaches it, and
Chromium can leave one parked, or still running, briefly after `terminate()` returns. Releasing a member
therefore closes its record without a wake: if a later notify wakes it, typically from the
member that reused its pages, its wait throws instead of returning to guest code.

An external root's embedder calls its exact `RootMemoryGroupMember.terminating()` in
`finally` immediately after invoking native terminate, before awaiting its result, including
when invocation throws. `stopped()` remains the assertion after successful physical stop
and cleanup. Broker-owned native stops perform the same ordering. A failed stop retains
capacity and backing debt. Neither cancellation nor a native terminate return proves memory
reclamation. Raw Wasm `memory.atomic.wait32/64`, guest busy loops and other service waits
are outside this cancellation path and can keep a stopped group's backing reserved on WebKit.

`shm_route_group` converts the current launched caller's own member pin to a group pin in
one owner step. It keeps the same unsigned 32-bit pin ID and changes no hold, pin count,
quota charge or backing charge. Unknown, unowned and already group-owned pins return
`-EBADF` without mutation. The pin survives every individual member's release and is
dropped at group end, or earlier by `shm_unpin` from any current launched member of that
same group. Concurrent unpins have one success, then `-EBADF`. `shm_route` and `shm_accept`
return `-EBADF` for group pins. Reserved, retained, released and replaced incarnations
gain no request authority. Ordinary member pins are unchanged.

Pin IDs use the caller's implicit group namespace. Equal numbers in different groups name
independent pins; no import selects another group's state. All u32 values, including IDs
above `0x7fffffff` passed as signed Wasm i32 arguments, retain their full unsigned value.
Group pins count against the existing total pin limit. A region frees only after its last
hold, pin and publication are gone. Releasing a region makes its pages reusable, without
reducing the group's logical high-water backing charge or proving physical memory return.
See [Regions and transit pins](memory-groups.md#regions-and-transit-pins) for guest cleanup.

`shm_publish` returns `-EINVAL` for a zero `kind` or equal `primary` and `companion`, `-EBADF` when
the caller does not hold a named region, and `-EAGAIN` when the publication limit or token space is
exhausted. A `companion` of zero means none. `shm_publication_open` returns `-EBADF` for an unknown,
withdrawn, other-group or wrong-kind token, and takes nothing. A module-style publication reports a
zero companion in all three companion fields. `shm_withdraw` returns `-EBADF` for repeats and for
any caller other than the publishing incarnation. Publication tokens and region handles are
unsigned 32-bit values read from output records. See
[Publications](memory-groups.md#publications).

Poll subscription **kind 7, FUTEX**, uses a watch ID. It is ready while `*addr != expected`, and
from the first `futex_wake` that hits the watch until `futex_unwatch`. Readiness consumes nothing.
Each watch is hit once: a wake selects only pending watches, so successive or concurrent partial
wakes reach distinct watches. Output records are validated before any owner state changes; an
invalid span returns `-EINVAL` with nothing created, held, pinned or consumed.
A hit increments the process directory's common wake word, so a member polling on that word parks
until it. Kind 7 is `-EINVAL` in a process that is not a group member.

## Network and preview

The network helper performs injected `fetch` operations and writes responses to a shared ring. The host side exposes nonblocking handles and preview HTTP framing. Preview routing and service-worker registration are consumer policies; Waffle exports the routing and protocol services without choosing a URL scope.

Shared hosts also carry pathname and abstract Unix stream sockets through `listenPath` and `connectPath`. The helper acknowledges `unix-listen`, `unix-connect`, `unix-shutdown-read` and `unix-close` through the same 12-byte reply cell. Socket nodes report Preview1 filetype 6 (`SOCKET_STREAM`). See [Unix-domain stream sockets](unix-sockets.md).

### Outbound connector

`RuntimeNetwork.createHelper` accepts an optional page-owned `connect?: NetConnect`. The connector
is called only for non-loopback `tcp-connect` requests and receives `{ host, port }` without a DNS
lookup in Waffle. It returns a `NetOutboundStream` with `readable`, `writable` and the actual remote
`PeerAddr`. Waffle does not import relay or carrier modules.

A configured non-loopback connect returns a handle immediately with `TCP_PENDING = 1` and local port
zero. The ring later carries `Kind.Open` with `{ local, peer }`, or `Kind.Error` with the mapped
`NetConnectError` code. While connecting, `read` and `write` return `AGAIN`, readiness is false,
and address calls return `ENOTCONN`. A shutdown is remembered until open. Close aborts a pending
connector; helper disposal cancels every connector stream.

The helper limits unread inbound bytes and unsettled outbound writes to 1 MiB per direction. A
`tcp-read` acknowledgement releases inbound credit; `Kind.Writable` releases a blocked writer.
Target EOF is `Kind.End` and does not prevent guest writes. Shutdown closes only the local write
side, while full close closes the write side gracefully and cancels reads.

### Loopback stream read counts

Shared hosts pass a four-byte `read` cell with loopback `tcp-connect`, `unix-connect` and both
families' `tcp-accept` requests. The guest's control grant pays for it. The helper counts deliveries
from the moment the connection opens, including data sent before accept. Connect and accept wait
for the helper to register the cell before the guest can read. The guest updates the count
before each read returns. The helper compares that count with the bytes it delivered, even if
the guest exits before the last `tcp-read` credit reaches the helper.

Both counts wrap modulo 2³¹. The 1 MiB receive window keeps the gap smaller than a full turn.
Once `SHUT_RD` drops a byte, the guest stores −1 permanently. Returning credit for discarded
bytes can then let the sender run through any number of turns without hiding an unread byte.

On a Unix stream, `SHUT_RD` waits for the helper to stop the peer's writes
(`unix-shutdown-read`). Later writes fail with `EPIPE` and add no unread bytes.
The reverse direction stays open. Closing with unread bytes resets the peer. Its writes fail
with `EPIPE` and leave `ECONNRESET` for one read after any queued bytes. Later reads return EOF.
A fully drained close goes straight to EOF after the queued bytes.

### Loopback TCP close

A listener close or helper disposal resets every unaccepted TCP connection, even with no data.
A connection stays unaccepted until the helper registers the accept. On an established connection,
closing with unread bytes resets the peer. Queued reply bytes remain readable. The first write
or the first read after those bytes reports the error once, even if the write learns of the reset
before the ring delivers the reply. A partial syscall returns its byte count and leaves the error
pending. Later reads reach EOF and writes fail with `EPIPE`.

A peer that only shuts down its writes can still read more data. After a clean full close, the
first nonempty TCP write succeeds and draws a reset. An empty write leaves that first write
available. The next write fails with `EPIPE` and reads stay at EOF after any queued data.
The ring and kernel sockets share this decision. A preview client that cancels a request,
rejects a receipt or is disposed resets its TCP connection immediately. A completed HTTP
response or an orderly raw connection close ends it gracefully.

A pending reset takes precedence over local read or write shutdown. If the peer already sent FIN,
reads stay at EOF and a reset leaves `EPIPE` for a write. A reset after peer FIN and local write
shutdown has no effect.

### Preview 1 launch sockets

Preview 1 has no standard `connect` import. A launcher can bind an already-connecting socket
at an explicit fd. Arbitrary unmodified programs cannot initiate connections through a missing
standard import. Unknown imports still fail linking. A launcher can also bind a virtual loopback
listener for standard `sock_accept` calls. This exposes no OS listener or inbound relay.

`@waffle-os/runtime/adapter/host` exports `createPreview1Network(runtime, options)` and the types
`Preview1NetworkOptions`, `Preview1SocketBinding`, `Preview1NetworkConnection` and `Preview1Network`.
The options are `{ sockets: readonly Preview1SocketBinding[], connect?: NetConnect }`.
Each binding is either `{ fd, socket: { connect: { host, port } } }` or
`{ fd, socket: { listen: { host, port } } }`. Targets use the existing `NetHost` connect and
virtual loopback bind rules. Wildcard binds still stay inside this runtime. The fd must be a
unique integer in `0..0x7fffffff`. Connect ports are in `1..65535`; listen also accepts port zero
for an ephemeral virtual port. Preview 1 has no standard address-query import.
The selected executor's `hostCallFd` is reserved for its host-call trampoline. Bootstrap rejects
socket bindings at that number with `ENOEXEC` before opening sockets or installing descriptors.
The launcher still disposes its network helper on this startup failure. Accepted descriptors
also skip that reserved number.

The function snapshots bindings before awaiting `runtime.network()`. Empty bindings resolve to
`undefined` without activating networking or process services. Nonempty bindings create a helper
on the responsive owner and return a single-launch `{ connection, dispose() }` owner. The
connector, credentials and Web Streams stay in that owner's realm. `dispose()` is idempotent.

`BrowserProcessBroker.launchWorker(context, { network, ...options })` takes this owner, transfers
its port and supplies `RuntimeWorkerRequest.network`. It disposes the helper on launch failure,
worker error, ordinary exit, revocation and physical stop. Do not pass the owner through
`request`. A manually launched worker instead receives `network.connection` in its request and
transfers `connection.port`; that launcher must dispose the owner on every exit and failed setup.

The exact cloneable connection payload is:

```ts
interface Preview1NetworkConnection {
  readonly ring: SharedArrayBuffer;
  readonly port: MessagePort;
  readonly sockets: readonly {
    readonly fd: number;
    readonly socket:
      | { readonly connect: { readonly host: string; readonly port: number } }
      | { readonly listen: { readonly host: string; readonly port: number } };
  }[];
}
```

The ring is Waffle's single-producer helper response ring. The port carries existing `NetRequest`
messages to that helper. Each shared host reserves a private 12-byte reply cell from its
control grant before guest entry. TCP and Unix calls use it one at a time. The host clears the
completion word before sending and reads the result only after the helper completes the call.
A Unix path request may complete asynchronously. A nested call cannot reuse the cell while
the sender is active or a reply is outstanding. Standalone hosts allocate no reply cell.

The descriptor-only `tcp-ready` request is `{ type: "tcp-ready", id, reply }`; its 12-byte reply contains completion 1, status
1 for writable or 0 for blocked, and value 0. Existing `tcp-write` reply bytes are unchanged. No function, helper instance, stream,
relay endpoint, token or credential is part of this payload. The generic bootstrap dynamically
loads the descriptor adapter only when socket bindings exist, reserves their exact numbers before
preopen placement, and installs them before instantiation. The root preopen moves from fd 3 to
the lowest free number. Socket targets 0, 1 and 2 replace default stdio. `inherited_fd` includes these sockets; `fd_prestat_get` excludes them.

A socket is a `Stream` with `kind: "socket"`. `fd_kind` returns 5. Both `fd_fdstat_get` and
`fd_filestat_get` report `SOCKET_STREAM`, filetype 6, or `SOCKET_DGRAM`, filetype 5, for a
`runtime_net` datagram socket, in every thread of the process. The kernel publishes the socket type in the
descriptor's slot, so an inherited descriptor reads it without a request. Its rights allow read, write, setting fd
flags, filestat, polling and shutdown. Listeners additionally carry `SOCK_ACCEPT`, right bit 29.
Accepted descriptors receive the listener's current rights without `SOCK_ACCEPT`, with zero inheriting
rights. Duplicate fds share flags, the handle and its final-close
lifetime. Passing a socket to a `runtime_proc` child returns `NOTSUP`, errno 58, before descriptor
export. Sockets may be rebound within the same process with `fd_reopen` or `dup`.

| Import                                                   | Socket behavior                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sock_send(fd, iovs, count, flags, out_written)`         | Flags must be zero, otherwise `NOTSUP`. Partial writes are valid. It waits for open and credit unless `FDFLAG_NONBLOCK` is set, which returns `AGAIN`. After write shutdown, writes return `PIPE`. A failed connect returns its mapped errno on the first send and `PIPE` on later sends.                                                                                                                                                                                                                |
| `sock_recv(fd, iovs, count, flags, out_read, out_flags)` | Flag 2 is `RECV_WAITALL`; it reads until full, EOF or error. Nonblocking calls return available partial bytes, or `AGAIN`. `RECV_PEEK` and unknown flags return `NOTSUP`. EOF returns zero bytes. Success writes zero to `out_flags`.                                                                                                                                                                                                                                                                    |
| `sock_shutdown(fd, how)`                                 | `1` discards and ends local reads without a wire FIN. `2` sends FIN after queued writes. `3` does both. Other values return `INVAL`. Peer FIN still permits writes.                                                                                                                                                                                                                                                                                                                                      |
| `fd_read`, `fd_write`                                    | Same descriptor I/O without socket flags.                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `poll_oneoff`                                            | Uses the existing multi-source readiness wait and the network ring's notification word. FD_READ reports buffered bytes in `nbytes`. A listener is read-ready while an accept is pending, with `nbytes` zero; it is never write-ready unless reporting an error. Readiness does not consume a connection. Errors appear in the event's errno. A peer FIN read event has HANGUP but does not end the local write side. FD_WRITE becomes unavailable when credit is exhausted and resumes after `Writable`. |
| `fd_close`                                               | The last reference closes gracefully, or resets a loopback TCP peer whose bytes the guest left unread, discarded ones included. Worker or owner disposal closes loopback connections the same way and resets other outstanding streams, including pending opens.                                                                                                                                                                                                                                         |
| `sock_accept(fd, flags, out_fd)`                         | A listener waits for a pending connection, or returns `AGAIN` when its own `FDFLAG_NONBLOCK` is set. Flags must be zero or `FDFLAG_NONBLOCK` 4, otherwise `INVAL`. They set the accepted socket's flags independently of the listener. Success writes a new fd as little-endian u32. A connected socket returns `INVAL`.                                                                                                                                                                                 |

For every `sock_*` call, a valid non-socket fd returns `NOTSOCK`, errno 57; an absent fd returns
`BADF`, errno 8. The adapter's `HOST_CALL_FD` special case in `sock_send` stays first and unchanged.
Socket iovecs and result spans are validated before I/O; faults return `FAULT`, errno 21.
Accept validates flags and the entire output span before consuming a connection or allocating a
socket descriptor. Errors leave the output and pending accept unchanged. Each accepted TCP
connection needs four grant bytes for its read count. Refusal returns `NOMEM` without charging
the grant. Polling and writing on an established socket consume no additional reply bytes.
Listener read, write and shutdown return `NOTCONN`, errno 53, or the original bind error. Non-loopback listen returns
`NOTSUP` even with an outbound connector. A bind conflict reports `ADDRINUSE`, errno 3.
Closing the last listener reference resets queued unaccepted connections but preserves accepted
sockets. Accepted sockets use the existing duplex I/O, EOF, shutdown, polling and final-close
rules. Revocation interrupts a blocking accept through the existing worker liveness check.

Listener bindings and right bit 29 are additive. Existing connected sockets still return `INVAL`
from `sock_accept`, and non-socket results stay unchanged. This additive socket contract did not require an interface increase under the bump
rule below. Existing socket calls retain their behavior; no old-shape fallback or version negotiation
is added. bun-wasm's separate `preview1Launcher` must adopt this connection payload and keep its
connector on the responsive page. That consumer handoff and a real outside line/echo exchange
are separate release gates. The scripted SSLRequest fixture proves bytes only, not a Postgres
query.

## Compatibility

Consumers pin the exact runtime build in their dependency and lockfile. Host compatibility is a separate package-metadata check, not a comparison of package versions or build identities.

The native-return execution-observation contract requires `waffleHostInterface` 2.
The 88-byte length-checked extended filestat cutover (`fd_filestat_ext`, `path_filestat_ext`,
removing the 80-byte `*_get_ext` imports) and `path_access` require `waffleHostInterface` 5.
Replacing `runtime_proc.{access_start,access_take,access_cancel}` and poll kind 5 with
synchronous `runtime_proc.exec_access` requires `waffleHostInterface` 6.
The 96-byte extended filestat, which adds a character device's number, requires
`waffleHostInterface` 7.
Prepared programs from wafflify revision 5 require `waffleHostInterface` 8. Compact captures,
grouped region stubs, per-exit sizing and the choice of outline when a target cannot be met
change `process()` output.

Runtime instances that share memory must be the same build. A host page and a worker bundled
with its own copy of `@waffle-os/runtime` (for example a prebundled shell worker) exchange pipe
buffers directly. Each pipe buffer carries a layout version, and attaching one from a different
layout throws an error that names both versions. There is no negotiation or downgrade path: use
the same `@waffle-os/runtime` version for the host and every bundled worker. Runtime builds from
before layout version 2 cannot detect a newer buffer.

Installable Waffle packages also carry a positive safe integer named `waffleHostInterface` in
their `package.json`. The runtime package provides the integer, and every family requires one. A
family is released only against a runtime whose integer equals its own. The release, rebind and
npm publish scripts (`scripts/program-release.ts`, `scripts/program-rebind.ts` and
`scripts/publish-programs-npm.ts`) refuse missing, malformed, non-positive, non-safe and
mismatched values, so every published family carries the integer of the runtime it was qualified
with.

The runtime does not read the integer when it loads a family. A family reaches the runtime through
the wildcard peer, so a consumer can install any family beside any runtime. At load time the
runtime checks each guest's imports by name instead: an import it does not provide refuses the
guest before instantiation with `unsupported import`. For an installed family that check is by
name only, so an import that keeps its name but changes its signature or meaning is not caught at
load time; only the release-time integer check guards against it. Raw Wasm spawned from the
filesystem also has its import signatures checked for the default namespaces. Install families from
a release qualified against the runtime you pin.

The integer covers the guest imports and public family modules that a family can observe. This
includes Preview 1, `runtime_fs`, `runtime_proc`, `runtime_shm`, the filesystem, process, and
memory-group services behind them, the network module, and the public program, search, and adapter entries of
`@waffle-os/runtime`. It covers signatures, results, errors, readiness, ordering,
authority, revocation, and lifetime rules.

Package versions, source commits, URLs, archive hashes, transformer inputs, producer receipts,
and artifact hashes remain integrity evidence. They do not substitute for
`waffleHostInterface`. A runtime implementation can change without an interface bump when the
observable contract stays compatible. Increase the integer monotonically when an old family cannot safely run on
the new contract. The integer counts breaking changes only. Adding a guest import or module export
never bumps it, even when a family starts calling the addition; an older runtime refuses that
guest as an unknown import, or fails to link that module import. A family's required integer
changes only when it is released or rebound for a runtime with a new integer. A removed export,
changed signature, or incompatible result, error, readiness, authority, or lifetime rule does
when a family can depend on it: a guest import any family calls, or a module export a family
imports. Every family is type-checked against the runtime in this repository
(`bun run programs:check`), so a changed export that no family imports does not, provided every
existing guest call keeps its meaning. Replacing `FileSystem.setMtime` with `setTimes` and adding
times to `FileStat` was such a change, and the Preview 1 time calls now do what their arguments
always asked for.

The family peer `waffle: "*"` controls package-manager placement only. It does not assert any
compatibility range. Source workspaces keep `devDependencies.waffle = "workspace:*"`; published
families have only the wildcard peer and never a Waffle dependency or optional dependency.
The release and rebind scripts enforce integer equality and install one physical runtime to
check it against, independently of that wildcard. The publish script checks the integer against
the qualified manifest and accepts only closures that release or rebind produced.

## Byte pathnames

WASI Preview 1 pathname operations (`path_open`, `path_filestat_get`, `path_filestat_set_times`,
`path_create_directory`, `path_remove_directory`, `path_unlink_file`, `path_rename`, `path_link`,
`path_symlink`, `path_readlink`, and `fd_readdir`) and `runtime_fs` pathname, mode, and watch
calls (`path_open_cooperative`, `path_permissions_get`, `path_filestat_set_mode`, `path_realpath`,
`path_probe`, `watch_read`, and `watch_next`) operate on lossless POSIX byte sequences.

- Any non-empty sequence of non-NUL bytes is a valid pathname or symlink target, with `/` (`0x2f`)
  as the only component separator.
- Persistent workspace volumes store symlink targets of up to 3,840 bytes. A longer target fails
  with `ENAMETOOLONG` (37) before the directory changes.
- Non-UTF-8 bytes round-trip through directory listings, `path_readlink`, `path_realpath`, and
  watch records without replacement by `U+FFFD`. Raw bytes such as `0x80` and `0x81` stay distinct
  from each other and from literal UTF-8 `0xef 0xbf 0xbd`.
- Host and workspace APIs use one canonical string codec (valid UTF-8 plus low-surrogate byte
  escapes for invalid bytes) and reject alternate spellings of the same byte sequence with
  `EINVAL` (28). This covers the page filesystem's path arguments and the names it returns:
  `lookup()` children, `listFiles()`, `stat()` and `resolvePath()` results, symlink targets, and
  watch event names. Raw `0xff` is `"\uDCFF"`, distinct from a literal `"\uFFFD"`, and a leading
  `U+FEFF` stays part of the name, so every listed key looks up the entry it came from.
- Process JSON (`spawn` and `exec`), `runtime_proc.cwd`, and executable lookup or access queries
  (`runtime_proc.exec_access`) remain strict UTF-8.

## Inode permission query

`runtime_fs.path_permissions_get(dirfd: u32, path_ptr: u32, path_len: u32, flags: u32, out_ptr: u32) -> i32`
returns zero or a positive WASI errno. The WASI adapter supplies the namespace without activating
process services. It checks the directory descriptor's `PATH_FILESTAT_GET` right, resolves the
relative byte pathname from that capability, and checks ancestor search permissions. The path
must be nonempty and contain no NUL byte. `flags` uses the same final-symlink rules as
`path_filestat_get`. Bit 0, `LOOKUPFLAGS_SYMLINK_FOLLOW`, follows a final symbolic link. Zero
leaves a final link alone unless the path ends in `/`, which demands a directory. Any other
flag bit returns `ENOTSUP`, errno 58.

Success writes exactly 16 bytes, four little-endian u32 words:

| Offset | Field           | Meaning                               |
| -----: | --------------- | ------------------------------------- |
|      0 | mode            | Actual stored inode mode              |
|      4 | modeSupported   | Bits with defined mode semantics      |
|      8 | access          | Effective-caller granted access bits  |
|     12 | accessSupported | Access bits the filesystem can answer |

Access bits are read 4, write 2 and search-or-execute 1. Supported clear bits deny access;
unsupported bits are unknown. Regular files support read/write, not registry execution.
Directories support read/write/search. See [inode policy](permissions.md) for the single
virtual principal, supported mode masks, sticky semantics and saved-metadata adoption.

Missing paths return `ENOENT`, errno 44; denied ancestor search returns `EACCES`, errno 2.
A target with no read/write grants still has queryable metadata and returns zero with clear
access bits. Missing descriptor rights return `ENOTCAPABLE`, errno 76, not inode denial.
Unsupported adapter metadata returns `ENOTSUP`, errno 58. Invalid pointers return `EFAULT`,
errno 21. Errors leave the output unchanged. This import does not extend or reinterpret the
standard 64-byte Preview1 filestat record, perform open-based inference, or fetch payloads.

## Inode mode mutation

The browser Waffle WASI adapter exposes two `runtime_fs` imports for changing regular-file and
directory permission modes. Both return zero on success or a positive WASI errno on failure.

```text
runtime_fs.path_filestat_set_mode(dirfd: u32, path_ptr: u32, path_len: u32, lookupflags: u32, mode: u32) -> i32
runtime_fs.fd_filestat_set_mode(fd: u32, mode: u32) -> i32
```

Two extended 64-bit descriptor rights gate these imports independently of timestamp, stat, and
data access rights.

| Right                          | Mask            | Gates                               |
| ------------------------------ | --------------- | ----------------------------------- |
| `RIGHT_FD_FILESTAT_SET_MODE`   | `0x1_0000_0000` | `runtime_fs.fd_filestat_set_mode`   |
| `RIGHT_PATH_FILESTAT_SET_MODE` | `0x2_0000_0000` | `runtime_fs.path_filestat_set_mode` |

Normal preopened directories start with both rights in their base and inheriting masks.
Callers receive a mode right through `path_open` when they request that bit and the parent
directory's inheriting rights include it. `fd_fdstat_set_rights` can remove either bit.

Both imports update the target inode's mode and `ctime`. Changes apply to the inode shared by
hard links and open descriptors, including retained unlinked files. Regular files accept mode
bits within `0777`, and directories accept bits within `01777`. Unsupported mode bits return
`ENOTSUP`, errno 58. The sole virtual principal owns every inode and may change its mode even
when the inode denies writes. See [inode policy](permissions.md) for effective access and persistence.

`path_filestat_set_mode` accepts only `LOOKUPFLAGS_SYMLINK_FOLLOW` in bit 0. Setting it follows
a final symbolic link. Zero leaves a final link unfollowed unless the path ends in `/`, which
requires a directory. Pathnames must be nonempty and free of NUL bytes; non-UTF-8 bytes are
preserved as raw POSIX bytes. Traversal
checks ancestor search permissions and follows the adapter's [symbolic link rules](#symbolic-links).

A missing descriptor right returns `ENOTCAPABLE`, errno 76. A pathname span outside guest memory
returns `EFAULT`, errno 21. An invalid pathname returns `EINVAL`, errno 28. Unknown flag bits,
an unfollowed final symlink, a target of an unsupported kind, or a filesystem adapter without mode
mutation support returns `ENOTSUP`, errno 58.

## Libc profile imports

Waffle's shared libc (see `docs/wasi-libc.md`) reaches system information, creation modes,
the process umask and inode ownership through these `runtime_fs` imports. Each returns zero or a positive WASI errno.
Only a command linked with `waffle-command-cwd.o` imports them; a stock link imports Preview 1
alone, and the process Worker loads the code that serves the profile only for a program that
imports it.

```text
runtime_fs.nprocessors(count_ptr: u32) -> errno
runtime_fs.uname_release(buf_ptr: u32, capacity: u32) -> errno
runtime_fs.umask(mask: u32, previous_ptr: u32) -> errno
runtime_fs.path_open_mode(dirfd: u32, dirflags: u32, path_ptr: u32, path_len: u32, oflags: u32,
  rights_base: u64, rights_inheriting: u64, fdflags: u32, mode: u32, fd_ptr: u32) -> errno
runtime_fs.path_create_directory_mode(dirfd: u32, path_ptr: u32, path_len: u32, mode: u32) -> errno
runtime_fs.path_mkfifo(dirfd: u32, path_ptr: u32, path_len: u32, mode: u32) -> errno
runtime_fs.path_truncate(dirfd: u32, path_ptr: u32, path_len: u32, size: u64) -> errno
runtime_fs.fd_filestat_ext(fd: u32, buf_ptr: u32, buf_len: u32) -> errno
runtime_fs.path_filestat_ext(dirfd: u32, lookupflags: u32, path_ptr: u32, path_len: u32,
  buf_ptr: u32, buf_len: u32) -> errno
runtime_fs.path_access(dirfd: u32, path_ptr: u32, path_len: u32, amode: u32,
  lookupflags: u32) -> errno
runtime_fs.chdir(path_ptr: u32, path_len: u32) -> errno
runtime_fs.fchdir(fd: u32) -> errno
runtime_fs.getcwd(buf_ptr: u32, capacity: u32, used_ptr: u32) -> errno
```

`nprocessors` writes the kernel's CPU count as a little-endian u32. Both
`sysconf(_SC_NPROCESSORS_ONLN)` and `sysconf(_SC_NPROCESSORS_CONF)` use this count.
The [memory group's](#memory-group-imports) `runtime_shm.parallelism` is a separate
scheduling hint. Changing it leaves the kernel's CPU count alone.
`uname_release` writes the UTF-8 release followed by a NUL. It returns `ERANGE` if
the buffer cannot hold both. Each call checks its entire output span first and returns
`EFAULT` for a span outside guest memory. Errors leave the output untouched.

Both imports use the filesystem kernel's `SYSTEM_INFO` request. It takes no arguments
and returns the count in the result word and the release bytes without a terminator
in the payload. These values also supply [procfs](vfs.md#proc). The requests need
no directory preopen or mounted procfs.

The filesystem kernel keeps one live umask per process. `umask` replaces it with `mask & 0777`
and writes the previous mask as a u32 at `previous_ptr`. Every thread of the process shares the
mask. A spawned child starts with its parent's mask at the moment of the spawn, and exec keeps
it, including after a failed exec. A root process starts with `022`.

`path_open_mode` and `path_create_directory_mode` are Preview 1's `path_open` and
`path_create_directory` with a requested mode. The kernel sets the new inode's mode in the same
operation, so no observer sees another mode and no second call needs the set-mode right:

- the permission bits are `mode & 0777 & ~umask`;
- a file never gets set-user-ID, set-group-ID or sticky bits from the request;
- a directory keeps a requested sticky bit, and gets set-group-ID only when its parent has it,
  together with the parent's group.

`path_open_mode` accepts three private oflags bits above Preview 1's.

- `O_NOCTTY` (16) prevents acquisition of a controlling terminal.
- Write intent (32) identifies `O_WRONLY` or `O_RDWR` because Preview 1 rights carry no access mode.
  An existing directory opened with write intent fails `EISDIR` in the same lookup.
- Close-on-exec (64) installs the new descriptor with `FD_CLOEXEC`, including on read-only opens.
  Reopening a descriptor alias sets the flag on the new binding independently of the source.

Plain `path_open` and `path_open_cooperative` refuse the write-intent and close-on-exec bits with
`EINVAL`. On every open call, `O_CREAT` together with `O_DIRECTORY` fails
`EINVAL` (28) before any lookup, as Linux's `build_open_flags` does since 6.4. An existing directory
opened with `O_CREAT` fails `EISDIR`, and with `O_EXCL` `EEXIST`, as Linux's `do_open` does.
Both refusals also apply to a directory reached through a descriptor's name, such as `/dev/fd/N`.

An existing file keeps its mode. A creation through a dangling final symbolic link gives the
target the requested mode. The open that creates a file gets the access it asked for whatever the
new mode is; the kernel's one open decides whether it created the file, so an entry that appears
or disappears during the call is either opened as an existing file or replaced by the caller's.

`path_mkfifo` is POSIX `mkfifo`: it creates a FIFO at a relative pathname from `dirfd`, which
must hold `RIGHT_PATH_CREATE_FILE`, with permission bits `mode & 0777 & ~umask`. Set-user-ID,
set-group-ID and sticky bits in the request are dropped, as for a file: the filesystem keeps
set-group-ID and sticky bits only on directories and set-user-ID on no inode, and `chmod` refuses
them on a FIFO with `ENOTSUP`. It reports
errors in Linux's order: a walk error, then `EEXIST` for any existing entry (a dangling symbolic
link included, never followed), then `ENOENT` for a trailing slash, then `EROFS` for a read-only
mount, then `EACCES` without write and search permission on the parent. `path_open` opens a
FIFO as POSIX does, after the `EEXIST` of `O_CREAT | O_EXCL` and the `ENOTDIR` of `O_DIRECTORY`:
read-only and write-only opens wait for the other side, `O_WRONLY | O_NONBLOCK` with no reader
fails with `ENXIO`, and `O_RDWR` never waits (see [the filesystem kernel](vfs.md)). A handled
signal ends a waiting open with `EINTR`, or restarts it when every handler is `SA_RESTART`, and a
job stop stops the process while its open waits. Exec, spawn and fork carry the end by its kernel
slot, as one open file description. The descriptor is a pipe end: `fd_filestat_get` reports the
FIFO's inode, and seeking fails with `ESPIPE`. Its `O_NONBLOCK` belongs to the open file
description, as on Linux: `fd_fdstat_set_flags` on one descriptor changes it for every duplicate.
Only `path_open` and spawn file actions can open a FIFO by name. Making the backing pipe
requires a page that serves pipes. Other open paths return `ENOTSUP`. As on Linux, `O_TRUNC` does not
truncate a FIFO, and truncating one by name fails with `EINVAL` before any permission check,
without opening it. A read-only mount never refuses a FIFO open with `EROFS`, because, as on
Linux, it refuses writes to files, directories and links only.

`path_truncate` is POSIX `truncate`: it sets the size of the file a relative pathname from `dirfd`
names, following a final symbolic link, without opening it. `dirfd` must hold
`RIGHT_PATH_FILESTAT_SET_SIZE`. A size of 2^63 or more, a negative `off_t`, fails `EINVAL` before
the name is looked up, as in Linux's `do_sys_truncate`; wasi-libc's `truncate` already refuses a
negative length. As Linux's `vfs_truncate`, a directory fails `EISDIR` and any other non-regular
file `EINVAL`. The kernel then decides the rest in Linux's order: a read-only mount fails
`EROFS`, a missing write permission `EACCES`, and a size above the largest file `EFBIG`. The name
is looked up as an open looks it up, descriptor and device names first: `/dev/fd/N`,
`/proc/self/fd/N` and `/dev/stdin`, `/dev/stdout` and `/dev/stderr` name the inode behind
descriptor N, checked against that inode's permission rather than the descriptor's access mode;
`/dev/null` and a terminal fail `EINVAL`, and a synthetic `/etc` file `EACCES`. No descriptor is
taken or closed, so the caller's record locks stay and a full descriptor table does not refuse it.

Preview 1's own `path_open` and `path_create_directory` request `0600` for files and `0700` for
directories, and the umask applies to them. A program linked without the profile therefore
creates private files and directories: `mkstemp` and `mkdtemp` get `0600` and `0700` or less,
never more.

The extended filestat is 96 bytes: the 64-byte Preview 1 record, four little-endian u32 words,
a little-endian u64 512-byte block count and a little-endian u64 device number. Preview 1's own
record and its padding are unchanged. `fd_filestat_ext` and `path_filestat_ext` require
`buf_len == 96`; any other length returns `EINVAL` without writing any destination byte.

| Offset | Field    | Meaning                                                                                  |
| ------ | -------- | ---------------------------------------------------------------------------------------- |
| 0      | filestat | The Preview 1 record                                                                     |
| 64     | flags    | Bit 0: `mode` is set. Bit 1: `uid` and `gid` are set. Bit 2: `blocks` is set. Bit 3: a FIFO. Bit 4: `rdev` is set |
| 68     | mode     | Permission, set-id and sticky bits (`07777`)                                             |
| 72     | uid      | The inode's owner                                                                        |
| 76     | gid      | The inode's group                                                                        |
| 80     | blocks   | Logical-size 512-byte block estimate (`ceil(size / 4096) * 8` for non-empty regular files, else 0; not always physical storage allocation, e.g. inline diskfs files) |
| 88     | rdev     | A character device's number in musl's `dev_t` layout, which `major()` and `minor()` decode |

Preview 1 has no FIFO filetype, so the Preview 1 record of a FIFO or a pipe descriptor reports
filetype 0 (unknown), and the extended filestat sets bit 3 (`FILESTAT_EXT_FIFO`), so the libc
profile's `fstat` of a pipe reports `S_IFIFO`, as Linux's does. A directory entry for a FIFO
reports filetype 0 (unknown) too, so wasi-libc's `readdir` stats the entry and reports `DT_FIFO` from
the extended filestat. A Unix socket's entry reports filetype 6 (`SOCKET_STREAM`), which `readdir`
reports as `DT_SOCK`, as it does filetype 5 (`SOCKET_DGRAM`).

### File identity

The Preview 1 record's `dev` names the filesystem that holds the inode, and `ino` the inode
within it, so two names are the same file only when both match, as on Linux. Every device number
is on major 0, as Linux numbers the filesystems it makes up itself:

| `dev` | Filesystem                                                                                 |
| ----- | ------------------------------------------------------------------------------------------ |
| 0:1   | The files the runtime answers itself: the synthetic `/etc` files and `/dev/null` with no filesystem entry |
| 0:2   | devfs, however often it is mounted, as Linux's devtmpfs is one filesystem                  |
| 0:3 … | Each other filesystem instance in the order it is created: the root store, each tmpfs mount such as `/tmp` and `/run`, and procfs |

Every filesystem numbers its inodes from its own root, so the mount roots share inode 1 and
differ in `dev`. A device has no inode of its own: its devfs node is the inode both a stat of the
name and an fstat of an open descriptor report, so `fd_filestat_get` of `/dev/null`, `/dev/ptmx`,
`/dev/tty` or `/dev/pts/N` agrees with `path_filestat_get` of the name. Pipes and sockets report
device 0, which no filesystem takes, so they never match a file. Linux instead gives them nonzero
devices on its own pipe and socket filesystems.

Every devfs device, such as `/dev/null`, `/dev/zero`, `/dev/urandom` or a terminal, reports
filetype 2 (`CHARACTER_DEVICE`) in `fd_filestat_get`, `path_filestat_get` and its directory entry,
from the main thread and from a thread alike.

Every VFS inode sets bit 2 (`FILESTAT_EXT_BLOCKS`) with its 512-byte block count (0 for empty
regular files and non-regular VFS inodes). A descriptor with no inode, such as a pipe, terminal
stream or socket, reports zero words, and flags zero apart from a pipe's bit 3 and a character
device's bit 4. The null device without devfs also sets bit 0 (`FILESTAT_EXT_MODE`) with mode
`0666`, as devfs's `/dev/null` does. The rights, lookup flags and errors are those of
`fd_filestat_get` and `path_filestat_get`.

Every character device sets bit 4 (`FILESTAT_EXT_RDEV`) with the number Linux gives it, so libc's
`st_rdev` tells two devices apart. GNU `cmp` and `diff` treat two character devices with the same
`st_rdev` as one file, and `cmp` stays quiet when its output is `/dev/null`.

| Device                                        | Number (major:minor) |
| --------------------------------------------- | -------------------- |
| `/dev/null`, and the null device without devfs | 1:3                  |
| `/dev/zero`                                   | 1:5                  |
| `/dev/full`                                   | 1:7                  |
| `/dev/random`                                 | 1:8                  |
| `/dev/urandom`                                | 1:9                  |
| `/dev/tty`                                    | 5:0                  |
| A terminal with no pseudo-terminal behind it  | 5:1 (the console)    |
| `/dev/ptmx`                                   | 5:2                  |
| `/dev/pts/N`                                  | 136:N                |

The page's own stdio terminal has no pseudo-terminal behind it, so it reports the console's
number, as a program writing to a Linux console sees.

`path_access` checks effective permissions (`F_OK` 0, `X_OK` 1, `W_OK` 2, `R_OK` 4) on a relative
pathname from `dirfd` in one VFS call. `dirfd` must be an open directory with
`RIGHT_PATH_FILESTAT_GET`; `amode` outside `0..7` or `lookupflags` outside `0..1` returns `EINVAL`.
When the underlying filesystem does not implement `access`, `path_access` returns `ENOSYS`.
Inside VFS, `F_OK` verifies existence and ancestor search permissions, and `R_OK`/`W_OK`/`X_OK`
check the target inode's mode bits and resolved mount flags (`W_OK` on a read-only mount returns
`EROFS`). Only when VFS returns `ENOENT` does the adapter check the synthetic `/etc` files
(`F_OK`/`R_OK` allowed, `W_OK` returns `EROFS`, `X_OK` returns `EACCES`). On success, `dirfd`'s
inheriting rights are checked (`RIGHT_FD_READDIR` for directories and `RIGHT_FD_READ` for
non-directories on `R_OK`, `RIGHT_FD_WRITE` on `W_OK`, returning `EACCES` when absent). Because
VFS runs before inheriting-rights attenuation, a read-only mount still reports `EROFS` even when
`RIGHT_FD_WRITE` is absent.

`chdir`, `fchdir` and `getcwd` manage the filesystem kernel's inode-pinned current working
directory. `chdir` and `fchdir` require an open root (`/`) preopen carrying
`RIGHT_PATH_FILESTAT_GET` (returning `ENOTCAPABLE` otherwise); `fchdir` also validates that `fd`
is an open directory descriptor (`EBADF` / `ENOTDIR`). `getcwd` writes the reconstructed canonical
UTF-8 path length into `used_ptr` (a little-endian u32), copies the path into `[buf_ptr, buf_ptr +
length)` when `length <= capacity`, and returns `ERANGE` without writing buffer bytes when
`capacity < length` (or `ENOENT` if the working directory has been unlinked). Relative Preview 1 and
`runtime_fs` path calls carrying the reserved `dirfd = 0xfffffffe` (`AT_FDCWD`) resolve from the
kernel working directory under the root (`/`) preopen's attenuated rights, failing with `EBADF`
when no root preopen is open.

## Threaded program imports

A program that imports `wasi.thread-spawn(i32) -> i32` and a shared `env.memory` runs as a
threaded process. Each thread is an image of that process: it maps the same shared memory and
links the same Preview 1, libc profile and `runtime_proc` imports as the main thread. A source
that imports `wasi.thread-spawn` more than once or with another signature, declares its own
memory, or exports `_start` or `wasi_thread_start(i32, i32)` with another signature fails with
`ENOEXEC`.

The ID returned by `wasi.thread-spawn` and passed to `wasi_thread_start` is local to
the current program image. It can equal another task's public ID. Use
`runtime_proc.thread_id()` to find the calling task in `/proc`, and
`runtime_proc.thread_id_of(local)` to find another thread of the same image.

A spawned thread takes no catchable signal, so the process's signals reach its main thread. In a
process row it has its own [signal mask](#signal-mask), which starts as its creator's and changes
only what the thread itself reports and passes on to the threads and children it creates. In an
own-memory member it keeps the member's fixed mask. Its `claim_signal`
and `sigsuspend` return `-28` (`EINVAL`). Its raise of a catchable signal is discarded, except that
`SIGTSTP`, `SIGTTIN`, `SIGTTOU` and `SIGCONT` act on the whole process. A write to a pipe with no
reader returns `EPIPE` without raising `SIGPIPE`, whatever the thread's mask holds.

## Canonical path query

`runtime_fs.path_realpath(dirfd: u32, path_ptr: u32, path_len: u32, buf_ptr: u32, buf_len: u32, used_ptr: u32) -> i32`
is `realpath(3)` in one filesystem request. Preview 1 has no such call, so a libc `realpath`
issues one `path_readlink` per path component, each a round trip to the filesystem worker. The
import returns zero or a positive WASI errno. The WASI adapter supplies it without activating
process services.

It checks the directory descriptor's `PATH_FILESTAT_GET` right and resolves the relative
pathname from that capability as `path_open` does. The pathname is its exact byte sequence,
including any leading `0xef 0xbb 0xbf` or non-UTF-8 bytes; an embedded NUL returns `EINVAL`,
errno 28. Resolution
follows every symbolic link, including the
final component, with the same 40-expansion limit. In the guest's root namespace (the root
preopen names the filesystem root) the result is an absolute path from the root, with `.`, `..`
and every link resolved, as Linux reports it. Otherwise lookups cannot leave the descriptor, and
the result is relative to it, `.` for the descriptor's directory itself.

Success writes the result's exact byte length to the u32 at `used_ptr` and the result bytes, with no
NUL terminator, to `buf_ptr`. A result longer than `buf_len` returns `ENOBUFS`, errno 42, with the
needed length at `used_ptr` and nothing written to the buffer, so the guest can retry with a
larger one. The result buffer and the four bytes at `used_ptr` must not overlap: overlapping
spans return `EINVAL` before any lookup or write.

Errors match `realpath(3)`: a missing component returns `ENOENT`, errno 44, a non-directory
component or a trailing slash after a non-directory returns `ENOTDIR`, errno 54, too many link
expansions return `ELOOP`, errno 32, and denied ancestor search returns `EACCES`, errno 2. An
absolute pathname, or an escape from a capability outside the root namespace, returns `EPERM`,
errno 63. A bad descriptor returns `EBADF`, errno 8, a descriptor that is not a directory returns
`ENOTDIR`, and a missing right returns `ENOTCAPABLE`, errno 76. Invalid pointers return
`EFAULT`, errno 21. The import never fetches file payloads.

## Path probe

`runtime_fs.path_probe(dirfd: u32, paths_ptr: u32, paths_len: u32, kind: u32, found_ptr: u32) -> i32`
finds the first of several pathnames that names a regular file or a directory, in one filesystem
request. Module resolvers probe many candidates for one specifier (`./x`, `./x.ts`, `./x.js`, ...,
and `node_modules/name` in every ancestor directory). Each `path_filestat_get` is a round trip to
the filesystem worker, and most candidates are misses. The import returns zero or a positive WASI
errno. The WASI adapter supplies it without activating process services.

`paths_ptr` and `paths_len` hold one to 64 pathnames, each followed by a NUL byte. Each pathname
is its exact byte sequence, including any leading `0xef 0xbb 0xbf` or non-UTF-8 bytes. `kind` 1 looks for a regular file and 2 for
a directory. Each pathname is looked up from `dirfd` as `path_filestat_get` with
`LOOKUPFLAGS_SYMLINK_FOLLOW` looks it up, so every link is followed, including the final one. The
lookups run in order, in one request, against one state of the tree, and stop at the first match.

Success writes the index of the first pathname that names a `kind` node to the u32 at
`found_ptr`, or `0xffffffff` when none does. A pathname that a stat could not resolve does not
match and is not an error: a missing component, `ENOTDIR`, `ELOOP`, a denied ancestor search, an
absolute pathname, an empty pathname and an escape from a capability outside the root namespace
all just fail to match. A symbolic link to the wanted kind matches; a dangling link does not.

A list that is empty, does not end in a NUL, or holds more than 64
pathnames returns `EINVAL`, errno 28, as does any other `kind`, before any lookup or write. The
call checks the directory descriptor's `PATH_FILESTAT_GET` right: a bad descriptor returns
`EBADF`, errno 8, a descriptor that is not a directory returns `ENOTDIR`, errno 54, and a missing
right returns `ENOTCAPABLE`, errno 76. Invalid pointers return `EFAULT`, errno 21. Errors leave
`found_ptr` unchanged. The import never fetches file payloads.

## Guest filesystem watches

A synchronous guest reads committed watch events through five `runtime_fs` imports. The WASI
adapter supplies them without activating process services. Opening a watch needs a filesystem that
offers watches (`FileSystem.watches`, which `FilesystemClient` provides), or returns `ENOTSUP`,
errno 58. Open, read and close return a **positive WASI errno, 0 on success**; readiness returns
an i32 boolean. Arguments are unsigned i32.
Calls with output spans validate every span before any state changes (`EFAULT` 21), and reject
overlapping output spans (`EINVAL` 28) before draining or writing. Output is
little-endian. Ids are process-local positive u32 values, never reused within the process. They
are not descriptors: `fd_kind`, `dup`, `fd_close`, spawn bindings, `/dev/fd` and `poll` don't see
them.

```text
runtime_fs.watch_open(fd: u32, flags: u32, out_id_ptr: u32) -> errno
  fd     an open file or directory descriptor of the caller; the watch follows that node's identity
  flags  bit0 RECURSIVE (descendants of a directory; ignored for a file). Other bits: EINVAL 28
  out    u32 id

runtime_fs.watch_ready() -> i32
  1        at least one registered watch may return records, end or an error
  0        no registered watches, or every registered watch is idle

runtime_fs.watch_read(id: u32, buf_ptr: u32, buf_len: u32, out_len_ptr: u32) -> errno
  0        out_len > 0: that many bytes of whole records written
           out_len = 0: end of stream (the overflow record was already returned). Close the id
  6        EAGAIN: open, nothing pending. Nothing written. No service round trip if the
           filesystem counter hasn't moved since the last service drain
  42       ENOBUFS: the first pending record doesn't fit; out_len = its size; nothing consumed
  8        EBADF: unknown or closed id
  11       ECANCELED: the filesystem connection was revoked (the id stays closable)

runtime_fs.watch_next(out_id_ptr: u32, buf_ptr: u32, buf_len: u32, out_len_ptr: u32) -> errno
  0        out_id = ready watch id; out_len > 0: whole records written; out_len = 0: end of stream
  6        EAGAIN: no registered watch has pending records, end or an error. out_id = 0
  42       ENOBUFS: out_id = ready watch id; out_len = first record size; nothing consumed
  28       EINVAL: output spans overlap (out_id, out_len, and buf when buf_len > 0); nothing drained
  other    watch-scoped service error (e.g. EACCES 2, ECANCELED 11): out_id = affected watch id,
           out_len = 0; unscoped service error: out_id = 0; or EFAULT 21 when out of guest memory

runtime_fs.watch_close(id: u32) -> errno       0, or 8 for an unknown or already closed id
```

Record (stride = `8 + ((name_len + 3) & ~3)`, or `8` when the name is null):

```text
u8  type      1 change, 2 rename, 3 overflow (terminal)
u8  0
u16 0
u32 name_len  raw byte length; 0xffffffff = null (file watch, or overflow)
u8[name_len]  relative path bytes, '/'-separated, no NUL; zero padding to 4
```

Watch behavior and delivery are implemented by the VFS kernel and WASI adapter. Overflow reports lost events; consumers must refresh their view.
`watch_next` collects the watches with pending records in one kernel call, however many watches are
open. Records that don't fit one kernel reply arrive on later calls in order.

`watch_open` checks read permission on the node, plus search for a directory, once at
registration as `inotify_add_watch` does (`EACCES` 2), and refuses an unlinked node (`ENOENT` 44).
A directory watch names entries relative to the directory; an in-scope rename reports the old name
and then the new one, both as type 2. A file watch follows its node wherever it is linked, through
renames and unlinks, with a null name. An event identical to the newest unread one merges into it.
More than 128 unread events on one watch become a single overflow record, which ends that watch.
A registration that races its process's exit fails and leaves no subscription behind.

## Positioned reads and writes

`fd_pread` and `fd_pwrite` read and write at an offset without moving the descriptor's own. Their
checks run in Linux `pread64(2)`'s and `pwrite64(2)`'s order:

- A descriptor that is not open returns `EBADF` (`8`). A descriptor without `RIGHT_FD_READ` or
  `RIGHT_FD_WRITE` together with `RIGHT_FD_SEEK` returns `ENOTCAPABLE` (`76`). This is a WASI
  rights check with no Linux counterpart; a pipe never holds `RIGHT_FD_SEEK`.
- A negative offset returns `EINVAL` (`28`). The offset is a `u64` passed as an `i64`, so one of
  2^63 or more arrives negative and counts as negative.
- Then the descriptor's kind: a directory returns `EISDIR` (`31`), a write to a synthetic `/etc`
  file `EACCES` (`2`), and any other descriptor that is not a regular file `ESPIPE` (`70`). A
  synthetic `/etc` file reads like a regular file.
- Offsets above 2^53−1 (`Number.MAX_SAFE_INTEGER`), the largest file offset the runtime holds,
  are past the end of any file. A read there returns 0 bytes, as Linux's read past `s_maxbytes`
  does. A write returns `EFBIG` (`22`), as `fd_allocate` and `fd_filestat_set_size` do for a size
  past the same bound.

## Advisory file locks

`runtime_fs` exposes inode-keyed advisory file locks matching Linux (`fs/locks.c`) and gVisor
(`pkg/sentry/fs/lock`), separating BSD open-file-description locks (`flock`) from POSIX byte-range
locks (`fcntl`), and additionally supporting Linux OFD byte-range locks (`F_OFD_*`). Both imports
return **positive WASI errno** (`0` on success).

```text
runtime_fs.fd_flock(fd: u32, operation: u32) -> errno
runtime_fs.fd_lock(
  fd: u32,
  cmd: u32,
  type: u32,
  whence: u32,
  start: i64,
  len: i64,
  out_ptr: u32,
) -> errno
```

### Whole-file locks (`fd_flock`)

`operation` uses the standard `sys/file.h` bits: `LOCK_SH` (`1`), `LOCK_EX` (`2`), `LOCK_UN` (`8`),
optionally OR'd with `LOCK_NB` (`4`). Exactly one base operation must be selected; unknown bits or
multiple base operations return `EINVAL` (`28`).

Locks are scoped to the **open file description (OFD)**:

- `dup` and descriptors inherited across `spawn`/`exec` share one OFD identity and therefore share
  the lock.
- Re-locking through the same OFD updates the mode: `LOCK_EX -> LOCK_SH` downgrades and wakes
  waiting shared lock requests; converting between `LOCK_SH` and `LOCK_EX` drops the prior lock
  before checking contention (matching Linux `flock(2)` even when `LOCK_NB` is set, so a failed
  nonblocking `LOCK_SH -> LOCK_EX` conversion returns `EAGAIN` without leaving `LOCK_SH` held and
  two blocking upgraders do not deadlock).
- No read or write right is required on `fd`; regular files and directories are lockable. Pipes,
  sockets, terminals and `/dev/null` return `EINVAL`.
- Closing the last descriptor referencing an OFD, or exit/revocation of all sessions holding that
  OFD, releases the lock automatically and wakes queued waiters.
- Lock metadata (active flocks, byte-range segments, queued waiters, and unsettled replies) is
  bounded; requests exceeding the limit return `ENOLCK` (`46`) without mutating state. `LOCK_UN`,
  non-splitting `F_UNLCK` (including whole-range unlocks), and descriptor closes always succeed; a
  middle-range `F_UNLCK` that splits one locked range into two when at the byte-range cap returns
  `ENOLCK` (`46`) without mutating state, matching Linux `fcntl(2)`.

### Byte-range locks (`fd_lock`)

`cmd` selects the operation: `0` = `F_GETLK`, `1` = `F_SETLK`, `2` = `F_SETLKW` (process-scoped
POSIX record locks), and `3` = `F_OFD_GETLK`, `4` = `F_OFD_SETLK`, `5` = `F_OFD_SETLKW`
(open-file-description-scoped byte-range locks). `type` is `0` = `F_RDLCK`, `1` = `F_WRLCK`, or
`2` = `F_UNLCK`. `whence` is `0` = `SEEK_SET`, `1` = `SEEK_CUR`, or `2` = `SEEK_END`. `len == 0`
locks through EOF (infinity); negative `len` locks `[pos + len, pos)`. Resulting negative offsets
return `EINVAL` (`28`); offsets above `Number.MAX_SAFE_INTEGER` return `EOVERFLOW` (`61`).

- Checks run in Linux `fcntl(2)`'s order. A descriptor that is not open returns `EBADF` (`8`)
  before anything else. Then an unknown `cmd`, `whence` or `type` returns `EINVAL`, and so does an
  invalid range, or `EOVERFLOW` for one past the largest offset. The range is checked before an
  `F_SETLK` type and the `F_GETLK` type is checked first, as Linux does. Then `F_GETLK` validates
  `out_ptr` (`EFAULT`, `21`); the other commands never read it. Only then is the descriptor's
  access mode checked, so an `F_UNLCK` on any open file succeeds.
- `F_SETLK` / `F_SETLKW` (and their `F_OFD_*` variants) require `RIGHT_FD_READ` for `F_RDLCK` and
  `RIGHT_FD_WRITE` for `F_WRLCK` (`EBADF`, `8`, otherwise).
- A lock owner never conflicts with itself: overlapping edits split, replace and coalesce ranges.
- POSIX record locks are owned by the logical process: thread members (`processKind: "thread"`)
  share ownership with their process leader, and locks survive a successful `exec` for descriptors
  inherited into the replacement image (while descriptors closed on `exec` release the process's
  POSIX locks on their inodes).
- `F_GETLK` / `F_OFD_GETLK` require `type` to be `F_RDLCK` or `F_WRLCK` (`F_UNLCK` returns
  `EINVAL`, `28`), validate the 24-byte little-endian output span at `out_ptr` (`EFAULT`, `21`, if
  invalid), and write `{ u32 type, i32 pid, i64 start, i64 len }` (`type = F_UNLCK` when no
  conflict exists; `pid = -1` for conflicting OFD locks, and `pid = 0` for a POSIX lock held by
  a handle that runs for no process, such as a public file handle).
- Blocking waits (`F_SETLKW`, `F_OFD_SETLKW`, and `fd_flock` without `LOCK_NB`) wait outside the
  VFS kernel's mutation path so lock holders can unlock, close or exit without
  stalling. POSIX `F_SETLKW` checks the wait-for graph and returns `EDEADLK` (`16`) on cycles.
- Handled signals interrupt blocking waits with `EINTR` (`27`); fatal signals unwind through the
  process signal guard; filesystem revocation returns `ECANCELED` (`11`). Cancelled requests that
  race a lock grant roll back only their own operation's acquired/modified byte sub-intervals and
  wake the next waiter without undoing disjoint edits by another holder of the same OFD.
- Per POSIX, closing **any** file descriptor referring to an inode releases all process-scoped
  POSIX record locks held by that process on that inode while leaving `flock` and `F_OFD_*` locks
  on other open file descriptions intact. Session revocation or process exit releases every lock
  whose sole remaining live holder was that session (and releases POSIX locks only once the last
  live thread/session of that logical process exits). Locks follow the inode across `rename` and
  `unlink`.

## Kernel POSIX sockets (`runtime_net`)

Guests that import `runtime_net` or inherit a kernel socket descriptor receive a per-worker 68 KiB
shared lane (`NET_LANE_BYTES`) routed to the Page-owned
`KernelSocketRouter`. All 15 imports return a positive WASI errno (`0` = `SUCCESS`), validate guest
memory spans before side effects (`EFAULT`, `21`), reacquire guest `Memory` after blocking calls,
and check process liveness before returning:

- `runtime_net.socket(domain: u32, type: u32, protocol: u32, out_fd_ptr: u32) -> u32`
- `runtime_net.socketpair(domain: u32, type: u32, protocol: u32, out_fds_ptr: u32) -> u32`
- `runtime_net.bind(fd: u32, addr_ptr: u32, addr_len: u32) -> u32`
- `runtime_net.listen(fd: u32, backlog: i32) -> u32`
- `runtime_net.connect(fd: u32, addr_ptr: u32, addr_len: u32) -> u32`
- `runtime_net.accept4(fd: u32, addr_ptr: u32, addr_len_ptr: u32, flags: u32, out_fd_ptr: u32) -> u32`
- `runtime_net.getsockname(fd: u32, addr_ptr: u32, addr_len_ptr: u32) -> u32`
- `runtime_net.getpeername(fd: u32, addr_ptr: u32, addr_len_ptr: u32) -> u32`
- `runtime_net.getsockopt(fd: u32, level: i32, optname: i32, val_ptr: u32, len_ptr: u32) -> u32`
- `runtime_net.setsockopt(fd: u32, level: i32, optname: i32, val_ptr: u32, val_len: u32) -> u32`
- `runtime_net.send(fd: u32, buf_ptr: u32, buf_len: u32, flags: u32, out_len_ptr: u32) -> u32`
- `runtime_net.recv(fd: u32, buf_ptr: u32, buf_len: u32, flags: u32, out_len_ptr: u32) -> u32`
- `runtime_net.sendto(fd: u32, buf_ptr: u32, buf_len: u32, flags: u32, addr_ptr: u32, addr_len: u32, out_len_ptr: u32) -> u32`
- `runtime_net.recvfrom(fd: u32, buf_ptr: u32, buf_len: u32, flags: u32, addr_ptr: u32, addr_len_ptr: u32, out_len_ptr: u32, out_flags_ptr: u32) -> u32`
- `runtime_net.shutdown(fd: u32, how: u32) -> u32`

Wire constants: `domain` is `1` (`INET4`), `2` (`INET6`), or `3` (`UNIX`); `type` base (`& 0xff`)
is `1` (`STREAM`) or `2` (`DGRAM`) with optional `SOCK_CLOEXEC` (`0x2000`) and `SOCK_NONBLOCK`
(`0x4000`); `protocol` is `0` (default), `6` (`TCP`, stream only) or `17` (`UDP`, datagram only);
`shutdown` `how` is `1` (`RD`), `2` (`WR`), or `3` (`RDWR`); send and receive flags are `MSG_PEEK`
(`1`), `MSG_WAITALL` (`2`), `MSG_TRUNC` (`0x20`, datagram receives only), `MSG_DONTWAIT` (`0x40`),
and `MSG_NOSIGNAL` (`0x4000`). Unsupported flags return `EOPNOTSUPP`. `AF_UNIX` datagram sockets
and `socketpair(AF_UNIX, SOCK_DGRAM)` return `EOPNOTSUPP`.

Datagram sockets (`DGRAM`) move one whole datagram per call:

- `sendto` sends to the wire address at `addr_ptr`, or to the connected peer when `addr_len` is
  `0`; `send` is `sendto` with no address. A datagram larger than 65,507 bytes of IPv4 traffic or
  65,527 of IPv6 traffic returns `EMSGSIZE` before anything is sent; a span over 65,527 bytes is
  refused before any of it is copied out of guest memory. A socket with no peer and no address
  returns `EDESTADDRREQ`. A zero-length datagram is a record.
- `recvfrom` takes the oldest record. `*out_len_ptr` is the bytes copied, or the record's full
  length when the input flags include `MSG_TRUNC`; `*out_flags_ptr` is `MSG_TRUNC` (`0x20`) when the
  record did not fit, whatever the input flags. The source address is written like an output
  address below. `MSG_PEEK` copies without taking the record. Every output span is checked before
  the record is taken. Receive staging never exceeds 65,527 bytes, however large the buffer or
  vectors. On a stream socket `recvfrom` is `recv` with no source (length `0`), and
  `sendto` ignores the address (TCP) or returns `EISCONN`/`EOPNOTSUPP` (`AF_UNIX`).
- `recv` takes one record too and honors input `MSG_TRUNC` the same way. A zero-capacity receive
  waits for a record and takes it; like every blocking receive it is interruptible, so a handled
  signal returns `EINTR`. A cancel observed before `connect`, `AF_UNSPEC`, a send or a receive
  takes effect leaves the socket unchanged.
- The first `sendto` or `connect` of an unbound socket binds the wildcard to an ephemeral port.
  Ports are exclusive across loopback aliases, wildcards, families and `IPV6_V6ONLY`
  (`SO_REUSEADDR` is accepted and shares nothing); the UDP port space is separate from TCP's.
- `connect` needs no listener. It sets the default destination and accepts only datagrams from
  that exact address and port; `getsockname` then reports the loopback address in the socket's
  family for a loopback peer and the wildcard for an external one. `connect` with the one-byte
  wire family `0` (`AF_UNSPEC`) drops the default destination and keeps the port and any external
  association; on a stream socket it returns `EAFNOSUPPORT`. A send to the connected peer, with
  no address or with any address naming that peer, that no socket receives leaves `ECONNREFUSED`
  pending for the next call and `SO_ERROR`. Sends to other destinations leave nothing pending.
- A receiver sees the loopback source in its own family: `127.0.0.1`, `::1`, or
  `::ffff:127.0.0.1` for IPv4 traffic to a dual-stack IPv6 socket. An `IPV6_V6ONLY` socket
  neither sends to nor hears IPv4.
- Destinations outside the loopback go through the calling process's `datagram` egress (see
  Outbound egress below); without one, `sendto` and `connect` return `ENETUNREACH`. Datagrams
  from external peers arrive with the peer's address, v4-mapped on a dual-stack IPv6 socket.
- A receive queue holds `SO_RCVBUF` bytes (default 212,992) and at most 256 records, each charged
  its payload plus a 24-byte header and at least 64 bytes. A datagram that does not fit is
  dropped whole; the sender is not told.
- Readiness: readable while a record (even empty) or a pending error is queued, writable while
  the socket's committed external datagrams leave room (below), and the error bit for a pending
  error without clearing `SO_ERROR`.
- If the namespace's network module fails, every datagram socket, bound or not, gets `ENETDOWN`
  in `SO_ERROR` once and stays readable; its receives return `ENETDOWN` instead of waiting. `listen` and `accept4`
  return `EOPNOTSUPP`; `shutdown` of an unconnected socket returns `ENOTCONN`.
- WASI `fd_read`, `fd_write`, `sock_recv` and `sock_send` on a datagram socket move one record per
  call. `sock_recv` accepts `RECV_PEEK` and `RECV_WAITALL` and reports `RECV_DATA_TRUNCATED` (`1`)
  in its `roflags` when the record did not fit.

Addresses use an ABI-neutral wire format: `INET4` is 7 bytes (`[1, port_be: u16, ipv4: 4B]`),
`INET6` is 23 bytes (`[2, port_be: u16, ipv6: 16B, scope_id_le: u32]`), and `UNIX` is `1 + N`
bytes (`0 <= N <= 108`, `[3, sun_path: N bytes]`, where `N = 0` is unnamed, a leading NUL byte
selects the abstract namespace, and other non-empty names resolve as POSIX pathnames under the
calling process's kernel root and `cwd`). Output address calls allow `addr_ptr == 0 && addr_len_ptr == 0`,
truncate to `*addr_len_ptr`, and write the full wire byte length to `*addr_len_ptr`.

Options (`getsockopt`/`setsockopt`) support `SOL_SOCKET` (`1`: read-only `SO_TYPE` `3`, `SO_ERROR`
`4` which clears on read, `SO_ACCEPTCONN` `30`, `SO_PROTOCOL` `38`, `SO_DOMAIN` `39`; read-write
`SO_REUSEADDR` `2`, `SO_SNDBUF` `7`, `SO_RCVBUF` `8`, `SO_KEEPALIVE` `9`, `SO_LINGER` `13`,
`SO_RCVTIMEO` `20`, `SO_SNDTIMEO` `21`; on datagram sockets `SO_BROADCAST` `6`, which reads `0` and
refuses `1` with `EOPNOTSUPP`), `SOL_TCP` (`6`: `TCP_NODELAY` `1`, TCP only), and `SOL_IPV6` (`41`:
`IPV6_V6ONLY` `26`). Blocking `recv`/`send`/`connect`/`accept4` park directly on the lane's
non-recycled `NET_WORD_PARK` word with cancel-before-effect signal handling.

An empty socket write reaches the send operation through `Wasi.fd_write`, `Wasi.sock_send`,
`runtime_proc.write` and `runtime_net.send`. It returns 0 on a healthy stream. A TCP socket that
has never connected reports `EPIPE`, as does a stream after `SHUT_WR`. After a TCP reset, the
first write reports any pending `ECONNRESET` without a signal. Once that error is consumed,
even an empty write fails with `EPIPE`. An empty pipe write returns 0 even when the last reader
has closed.

On `EPIPE`, kernel socket writes and non-empty pipe writes raise `SIGPIPE` on the main thread,
subject to the signal mask and disposition. `MSG_NOSIGNAL` suppresses the signal. Other threads
and host diagnostic writes discard it. [Preview 1 launch sockets](#preview-1-launch-sockets)
return the error without raising a signal.

Preview 1 uses `fd_write` for both `write` and `writev`. When all vectors are empty, Waffle
libc checks the descriptor with `fd_fdstat_get` and returns zero for a writable descriptor
without calling `fd_write`. This preserves the different Linux results for the two calls.

### Outbound egress

Each process holds one page-owned `NetworkEgress` record (`{ connect?, datagram?, resolve? }`).
A worker launch that passes `WorkerLaunchOptions.networkEgress` sets it for that process from that
launch on, once the page accepts the launch; a refused launch changes nothing. Waffle copies the
record once and never sends it to a Worker. A launch without one keeps the process's record across
`exec`. A spawned or `fork()`ed child takes the record of the image that issued it, whether or not
that image has a socket lane. The page captures it when it receives the spawn, so a parent that
later execs with another record or is reaped before the child launches does not change it. A spawn
from an image the page did not launch, such as a host command, gives the child no record. The page
drops an image's record once the owner settles that image after `exec` or exit. A
`fork()` child in child mode connects with its parent's record. The record does not decide whether
a process gets a lane.

A non-loopback TCP `connect` calls the caller's `connect` and keeps that connection for its
lifetime: a connected descriptor inherited by another process, or kept after its parent exits,
still reaches the same peer. An unconnected socket carries no authority; its `connect` uses the
calling process's record and returns `ENETUNREACH` when that record has no `connect`. DNS
queries use `resolve`; see [Name resolution](#name-resolution).

The target a guest `connect` hands to `connect` is numeric: `{ host, port, names? }`. `names`
holds up to two names, the most recent first, whose answers through the kernel DNS forwarder gave
the calling process's record that address. Each record keeps these hints for at most 4,096
addresses, dropping the least recently used, and at most two names per address. A name lasts
until the shortest TTL along its answer's CNAME path runs out; a later answer for it sets a new
expiry from its own TTL (a TTL of zero removes the hint at once), and a connect never renews it.
The names are read when the connector is called, so none has expired by then. A v4-mapped IPv6 address finds the hints
of the IPv4 address it maps. Hints are candidates only: `host` is still the one target, and a
connector such as the relay client resolves each name again before it lets the name authorize
`host`. Without a live hint the target has no `names`.

A UDP send to a non-loopback peer uses the caller's `datagram`. The socket's first external send
opens one association with `datagram.open(4 | 6, signal)` (the socket's family) and binds the
socket to an ephemeral port if it has none; `connect` to an external peer only checks that the
caller has `datagram` and opens nothing. The association stays bound to the record that opened
it: a send on it by a process holding any other record, or none, returns `EACCES`, including
through an inherited descriptor. A process with the same record, such as a spawned child that
inherited it, sends on it normally. Receiving needs no authority. Each datagram's target is
`{ host, port, names? }`: the numeric peer and the names the calling process's record holds for it,
chosen as for TCP above but read when the send commits. A committed datagram may wait in the queue,
so a name can expire before the connector sees it. That is harmless: the relay looks each name up
again and admits `host` only if the name still answers it.

A send commits when the socket queues it for the association, before the association has
opened; the call then returns the datagram's length and never reports it retryable. The queue
holds at most 64 datagrams and `SO_SNDBUF` bytes (an empty queue takes any one datagram); while
it is full, a nonblocking send returns `EAGAIN`, a blocking send waits (honoring `SO_SNDTIMEO`,
cancellation and signals, which leave nothing committed), and the socket is not writable. A send
goes where it was addressed when the call started: a `connect` while it waits changes only later
calls. Raising `SO_SNDBUF` so that more fits wakes waiting senders and `POLLOUT` waiters; a change that adds no room wakes nobody. Queued
datagrams go to `trySend` in order while it returns `true`, then wait for `writable()`. None
exceeds its destination's limit: 65,507 bytes to an IPv4 or IPv4-mapped peer, 65,527 to IPv6. Received
datagrams are handed over synchronously and queued whole or dropped whole under the receive
limits above; a connected socket drops those from any other peer.

If `open` throws or rejects, or `closed` settles, the association is gone: its queued datagrams are
dropped, and the socket gets a pending error that the next call returns and `SO_ERROR` reports
(`NetConnectError` codes map as for TCP, anything else and a close the socket did not ask for
are `ECONNRESET`). The next external send opens a new association with the caller's record. The
socket owns the association: the last close of its descriptors, the namespace's failure and
runtime disposal abort an open in flight, close the association, and close one that opens late.
Waffle reports no ICMP errors for external peers.

### Name resolution

Programs linked with `waffle-sockets.o` carry musl 1.2.6's resolver (`getaddrinfo`,
`getnameinfo`, `gethostbyname`, `res_query`, `res_send` and the rest of `<netdb.h>` and
`<resolv.h>`). As on Linux with musl, it reads `/etc/hosts`, then asks the nameservers in
`/etc/resolv.conf` over UDP, retrying over TCP when a reply is truncated; it does not read
`/etc/nsswitch.conf`, and it maps service names with `/etc/services`. Waffle synthesizes all three
files (see [Synthetic `/etc` files](#synthetic-etc-files)): `/etc/resolv.conf` names the forwarder
below with musl's default `timeout:5` and `attempts:2` written out, and `/etc/hosts` names
`localhost` for both loopback families. A physical file at one of those paths replaces the
synthetic one.

The namespace reserves UDP and TCP port 53 when the network starts, so `bind` to port 53 on any
loopback address, wildcard or family returns `EADDRINUSE`. A kernel DNS forwarder serves
`127.0.0.1:53` (not `::1`), like Docker's embedded DNS or systemd-resolved's stub listener. It is
not a listener: it never appears in listener snapshots or previews. It starts serving when the
runtime serves its first socket lane or a page-side [name lookup](network-lookup.md) first needs
DNS; before that, a datagram to it is dropped and a connection to it closed. Page-side lookups
(`RuntimeNetwork.lookup`, `NetHost.lookupStart`) send their queries through the same exchanges,
under the egress record their caller or helper holds.

- **Queries.** It serves queries with `QR` clear, opcode `QUERY`, one question and class `IN`.
  Another opcode, another class or an `OPT` question gets `NOTIMP`; an unreadable question, two
  `OPT` records or a UDP query over its reply limit gets `FORMERR`. A message shorter than a
  header, or one with `QR` set, gets no reply.
- **Authority.** A query goes to the `resolve` of the egress record its sender held at that
  `sendto` (UDP) or at its `connect` (TCP), never one chosen by source port or by whoever started
  the forwarder. With no `resolve`, as for a process without one or a ring helper's connection,
  the reply is `SERVFAIL`; musl then retries and `getaddrinfo` returns `EAI_AGAIN` once its
  timeout passes.
- **Exchanges.** `resolve` receives the query under a transaction ID the forwarder picks. Only
  a response with that ID and the same question (name compared ignoring ASCII case, type and
  class) is answered; any other response is ignored. Each query is its own exchange, so
  identical queries in flight are not merged and a late response to an earlier, finished one
  goes nowhere. No usable response within 2 s, or a rejected `resolve`, gets `SERVFAIL`. The
  exchange's signal aborts at that deadline, at the last close of the asking UDP socket or the
  client's full close of the asking TCP connection, and at runtime disposal. A full close also
  drops the connection's unsent replies; after a write half-close (`shutdown(SHUT_WR)`) the
  connection still gets its answers, then closes.
- **Replies.** A reply carries the query's own ID and comes from `127.0.0.1:53`
  (`::ffff:127.0.0.1` for a dual-stack IPv6 socket). Over UDP a reply may be 512 bytes, or with
  `OPT` the advertised payload size clamped to 512–4,096; a larger response is sent as its header
  with `TC` set, its question and, if the query had one, an `OPT` record, so the client retries
  over TCP. Over TCP each message has a two-byte length; a query may be 4,096 bytes (a longer
  frame closes the connection) and a reply 65,535.
- **Hints.** When `resolve` returns a complete `NOERROR` answer to an `A` or `AAAA` question,
  the question's record learns each address of that type and class `IN` at the end of the
  answer's CNAME chain, under the question name, as described in
  [Outbound egress](#outbound-egress). The chain must start at the question name, give each name
  on it at most one `IN` CNAME to a name not yet on it, and hold at most eight hops; any other
  shape, an unreadable record or a question name that is not a hostname adds nothing. Ignored,
  late and failed exchanges add nothing.
- **Truncation.** An answer `resolve` returns with `TC` already set may hold partial record sets
  (RFC 2181 §9), so it neither adds nor removes a hint. The forwarder's own truncation of a UDP
  reply over the guest's limit does not affect learning: the hints come from the complete answer
  `resolve` returned. The guest's retry over TCP is a new exchange through `resolve`, so its
  answer, which the UDP size limit does not cap, may differ and teaches hints of its own.
- **Bounds.** At most 64 exchanges per runtime wait on `resolve`; another query gets `SERVFAIL`
  at once. At most 16 TCP connections are open; another is closed at once. A connection reads no
  further while 4 of its queries are unanswered or unsent, so at most four replies (up to
  65,537 framed bytes each) wait for a client that does not read. It closes after 10 s in which
  it neither read a query nor wrote reply bytes, unless an exchange is still pending. The
  reserved UDP port holds one of the 512 endpoint records.

## Fork (Phase 1)

```text
runtime_proc.fork_begin() -> i32
runtime_proc.fork_exit(code: i32) -> i32
runtime_proc.fork_restore() -> i32
```

Phase 1 fork supports single-threaded, statically linked images with private linear memory and a process owner:

- `fork_begin()` checks the profile (returning `-ENOSYS` on the thread route, when sibling threads live, for shared memory, memory groups, link plans, graphics, or custom executor namespaces, and `-EAGAIN` when already in child mode). On success it reserves a hidden child PID and child VFS context in one owner request, snapshots linear memory (charged to the physical image until restored or Worker stop), switches to a local child signal view and child descriptor layer, and returns `0`. Any pre-entry failure rolls back the snapshot, charge, and reservation and returns `-ENOMEM` (or the negative WASI errno).
- While in child mode:
  - `getpid`, `process_id` and `thread_id` return the reserved child PID. `parent_process_id` returns the parent's logical PID. After `fork_restore()`, the caller sees its original task ID again.
  - `thread_id_of` returns `-ENOSYS`: the borrowed child has no threads of its own and never resolves the parent's.
  - `exec` runs precommit target validation on the page (checking static `_start` and `memory` exports and refusing hosted targets with `ENOEXEC` after admission policy) before committing a staged child successor through the owner. Negative errnos keep child mode active for retry or `_exit`.
  - `fork_exit(code)` commits a preset-outcome exit without launching a Worker.
  - Child-mode terminal triggers (`fork_exit`, successful `exec`, or a child-local terminating signal via `signal` (including mode `9`, `ABORT`), `signal_mask`, or `default_signal`) return `+1` to signal a pending parent landing. Until `fork_restore()` runs, every other host import traps, except `runtime_proc.signal(0, 4)` (`CHECK_FATAL`, which returns `+1` so libc `EPIPE` write/send wrappers can jump to `fork_restore`) and up to 16 internal `runtime_proc.__waffle_fatal` checkpoints inserted by `rewriteInterrupts` on landing function prologues (each still polls the physical outcome so a physical kill unwinds immediately; the 17th checkpoint traps).
  - Refusals in child mode: `spawn`, `inherited_fd`, `access_*`, `setpgid`, `setsid`, `poll` kinds 3/5/7, `path_open_cooperative`, and `runtime_fs.watch_*` return `-ENOSYS` (`ENOSYS` for WASI/fs calls); `waitid`, `wait_job`, `start_status`, `release_start_status`, `probe_process`, `job_of`, `spawn_error(pid != 0)`, and `poll` kinds 2/4/6 return `-ECHILD`; non-self `kill`, `kill_job`, `kill_group`, `getpgid`, and `getsid` return `-EPERM`; POSIX `runtime_fs.fd_lock` returns `ENOLCK` (OFD locks remain allowed); `wasi_snapshot_preview1.proc_exit` traps.
- `fork_restore()` restores the snapshotted linear memory (zeroing any grown extent and refreshing host views), drops the snapshot charge, exits the child descriptor layer and signal view, and returns the child PID (`> 0`). Calling `fork_restore()` with no pending landing traps.
## Internal network module

The Rust socket module is not a guest import namespace. Its virtual loopback commands and address rules are unchanged by the outbound connector. Trusted embedders use the separate [Network module ABI](network-module.md). Browser instances do not provide OS socket authority.
