# Endpoint slot follow-ups

Status: Approved, scheduled later.

Every pipe end, terminal endpoint, device and host stream a kernel-attached descriptor table binds
now holds a kernel slot with its exact grant. A process makes one lane request per slot it creates
or closes. `INSTALL_PIPE` installs both ends of a pipe in one request, and `CLOSE_MANY` closes a
batch (exit, the exec sweep), so the remaining per-descriptor cost falls on single `dup`, `dup2`
and `close` calls and on device opens. Guest descriptor numbers are the kernel's slot numbers, and a
lane adopts a slot another lane of its process created on first use. Items 1 to 3 are follow-ups.
The known bug section below is not: it must be fixed before a process runs two kernel-attached
descriptor tables.

## 1. A move flag for `DUP2`

Shells and `posix_spawn` redirect with `dup2(fd, target)` followed by `close(fd)`. That is two lane
requests where one would do. The kernel side exists: `Dup2Flag.MOVE` replaces the target slot and
closes the source in one turn, and `fd_renumber` already uses it. What remains is the hint from
libc: the guest cannot tell from a `dup2` call alone that a `close` follows, so wasi-libc's spawn
file actions and the shell's redirection path need a Waffle `dup2`-and-close entry point that maps
to the move.

Done when spawn file actions and shell redirection make one lane request per redirection, with a
conformance test that the source fd is closed and the target holds the source's description.

## 2. A cheaper lane round trip

Each lane request costs a few microseconds on Bun, mostly the `Atomics.wait` park and wake and the
kernel's asynchronous dispatch. Two directions to measure:

- A bounded spin on the reply word before parking, for the slot bookkeeping requests (`DUP`,
  `CLOSE`, `INSTALL_ENDPOINT`, `INSTALL_PIPE`, `NARROW_GRANT`, `DESCRIBE_SLOT`) the kernel answers
  without I/O.
- A synchronous dispatch path in the kernel for those same requests, so they skip the promise hops
  the I/O requests need.

Measure both with the endpoint microbenchmarks (pipe create and close, pipe-end dup and close,
`/dev/null` open and close) and the spawn latency benchmark, on Bun and in Chromium, Firefox and
WebKit Workers. Keep either only if it pays without costing idle CPU.

## 3. Endpoints another realm holds

Pipe ends are done. A lane that installs a pipe end hands the kernel the ring reference it owns;
another lane of the process reaches the end with `ENDPOINT_IO`, which the kernel serves from a
mapping of the pipe it asks the page for, and the process's last close of the end releases the
reference from whichever lane closes it (`vfs/kernel/pipe-ring-holds.ts`,
`vfs/worker/pipe-ring-relay.ts`, `core/relayed-pipe.ts`).

What remains:

- Terminal endpoints, host streams and `SYNTHETIC_FILE` device slots still adopt as unmappable
  streams, and their I/O fails `ENOTSUP`. A terminal endpoint is served by the process owner, so a
  lane can build it over its own owner transport; a web-terminal host stream writes the root's
  terminal output buffer, which every image maps; a synthetic `/etc` file can be built from the
  page's table.
  After that, only streams an embedder passes as a Worker's stdio (`WorkerExecutor.stdio`) and the
  default callback terminal without an output buffer stay `ENOTSUP`; the default launcher uses
  neither.
- No launcher calls `installRelayedPipes` yet, since every process still runs one lane. The
  thread launch calls it on each sibling lane's descriptor table with the process's wake word.
- An exec successor's and a fork child's cloned pipe slots hold no ring: the successor and the
  child install no endpoint, so the kernel cannot relay those ends to their other lanes. The
  thread launch needs these to install, or the clone to carry, the ring.
- A relayed end shares no fdflags with the holder, so `O_NONBLOCK` set in one lane does not apply in
  another, and a blocked relayed transfer waits on the process wake word in 50 ms steps without
  the guest's signal interruption hooks. The thread launch supplies both.

Done when a lane in one Worker can read and write a terminal or host stream whose stream another
Worker holds, with a test that drives I/O both ways.

## Known bug: a lane's exec or spawn drops descriptors only a sibling lane used

`snapshotAll` and `inheritable` list the bindings a table holds, not every slot its process holds.
A lane that never touched a sibling's descriptor leaves it out of an exec or spawn it starts: exact
exec drops it, which POSIX does not allow, and exact spawn does not export it. No process runs two
kernel-attached tables yet (the legacy threads route keeps one table in its service Worker), so
nothing reaches this today. Threads on their own lanes do, so the thread launch must fix it.

The fix lists the kernel's slots (`listEntries`, which already hides the runtime band) and adopts
what the table misses before exporting.

Fixed when a test passes in which lane A opens a descriptor lane B never touches, lane B then execs
and spawns, and the exec image and the spawned child both hold the descriptor at its number.
