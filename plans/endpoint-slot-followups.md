# Endpoint slot follow-ups

Status: Approved, scheduled later. Item 3 is required before threads run on their own lanes.

Every pipe end, terminal endpoint, device and host stream a kernel-attached descriptor table binds
now holds a kernel slot with its exact grant. A process makes one lane request per slot it creates
or closes. `INSTALL_PIPE` installs both ends of a pipe in one request, and `CLOSE_MANY` closes a
batch (exit, the exec sweep), so the remaining per-descriptor cost falls on single `dup`, `dup2`
and `close` calls and on device opens. Guest descriptor numbers are the kernel's slot numbers. A lane adopts a slot
another lane of its process created on first use, and its exec or spawn exports every slot the
process holds, adopting the ones it never used.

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

A lane that misses a pipe end, terminal or host stream adopts it as an unmappable stream: fdstat,
dup and close work against its slot, and I/O fails `ENOTSUP`. Every lane of a process runs in its
own Worker, and the stream lives in the Worker that created it, so no lane can map another's.
Sockets and files adopt fully: a socket serves I/O through the adopting lane's socket client, and a
file through its own kernel handle.

Reaching such an endpoint needs a relay from the realm that holds it, which also replaces the
legacy spawn route that still exports stream objects. `SYNTHETIC_FILE` and `HOST_STREAM` device slots
take the same path. Exec and spawn need it too: a lane exports every slot of its process, and the
descriptor codec has no token for an unmappable stream, so an exec or spawn that carries one fails
`ENOTSUP` until the relay exports it by slot.

The thread launch waits for this item. A thread on its own lane adopts the main lane's stdio as
unmappable streams, so until the relay lands, every exact spawn or exec from a non-main thread that
carries a sibling's pipe, terminal or host stream fails `ENOTSUP`.

Done when a lane in one Worker can read and write a pipe end, terminal or host stream whose stream
another Worker holds, and exec or spawn from that lane carries it, with a test that drives I/O both
ways.

## 4. An interruptible attach wait

A lane whose attach the kernel has not yet acknowledged waits for the acknowledgement on its first
slot read (`settleAttachSync`), and a signal cannot interrupt that wait. A thread lane attaches
while its process runs, so the thread launch makes the wait interruptible as other lane waits are.
