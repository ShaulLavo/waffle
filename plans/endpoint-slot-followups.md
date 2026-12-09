# Endpoint slot follow-ups

Status: Approved, scheduled later.

Every pipe end, terminal endpoint, device and host stream a kernel-attached descriptor table binds
now holds a kernel slot with its exact grant. A process makes one lane request per slot it creates
or closes. `INSTALL_PIPE` installs both ends of a pipe in one request, and `CLOSE_MANY` closes a
batch (exit, the exec sweep), so the remaining per-descriptor cost falls on single `dup`, `dup2`
and `close` calls and on device opens. The items below are follow-ups, not known bugs.

## 1. A move flag for `DUP2`

Shells and `posix_spawn` redirect with `dup2(fd, target)` followed by `close(fd)`. That is two lane
requests where one would do. A `DUP2` flag that also closes the source slot in the same kernel turn
removes the second request. The guest cannot tell from a `dup2` call alone that a `close` follows,
so this needs a hint from libc: a Waffle `dup2`-and-close entry point that wasi-libc's spawn file
actions and the shell's redirection path call. The kernel side is small, because `DUP2` already
replaces the target slot in place.

Done when spawn file actions and shell redirection make one lane request per redirection, with a
conformance test that the source fd is closed and the target holds the source's description.

## 2. A cheaper lane round trip

Each lane request costs a few microseconds on Bun, mostly the `Atomics.wait` park and wake and the
kernel's asynchronous dispatch. Two directions to measure:

- A bounded spin on the reply word before parking, for the slot bookkeeping requests (`DUP`,
  `CLOSE`, `INSTALL_ENDPOINT`, `INSTALL_PIPE`, `NARROW_GRANT`) the kernel answers without I/O.
- A synchronous dispatch path in the kernel for those same requests, so they skip the promise hops
  the I/O requests need.

Measure both with the endpoint microbenchmarks (pipe create and close, pipe-end dup and close,
`/dev/null` open and close) and the spawn latency benchmark, on Bun and in Chromium, Firefox and
WebKit Workers. Keep either only if it pays without costing idle CPU.

## 3. Pipe ids the broker registers

The kernel gives each pipe an id, with the read end at endpoint `2 * id` and the write end at
`2 * id + 1`. `INSTALL_PIPE` assigns one id to both ends; an end installed alone with
`INSTALL_ENDPOINT`, such as one another process inherits, gets a fresh id, because the kernel
cannot check a pipe id the guest names. Adopt-on-miss for pipe
slots and kernel-driven pipe-end retirement both need to map a slot back to its pipe ring.

Register `pipe id -> pipe capability` with `WorkerPipeBroker` when `INSTALL_PIPE` runs, and let
`INSTALL_ENDPOINT` accept a registered id for an inherited end. Then every end of one pipe carries
one id in every process, and the kernel can resolve it.
