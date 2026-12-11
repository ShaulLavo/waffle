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

Pipe ends are relayed. A lane that installs a pipe end hands the kernel the ring reference it owns;
another lane of the process reaches the end with `ENDPOINT_IO`, which the kernel serves from a
mapping of the pipe it asks the page for, and the process's last close of the end releases the
reference from whichever lane closes it (`vfs/kernel/endpoint-holds.ts`,
`vfs/worker/pipe-ring-relay.ts`, `core/relay/pipe.ts`).

Synthetic `/etc` files and the root's page terminal destinations are relayed too. A synthetic
file's slot names the file as its device unit and carries the id of the offset cell its opener
posted to the page; another lane builds the text itself and reads, seeks and tells through
`ENDPOINT_IO`, which the kernel runs on the cell (`core/relay/synthetic.ts`,
`vfs/worker/cursor-relay.ts`, `browser/process-broker/served-cursors.ts`). A runtime terminal's
slot names its destination, and another lane writes it through its own terminal output buffer
(`installRuntimeTerminals` in `browser/terminal-output.ts`). The default launcher's stdin is a
named destination too, read as end of file. A pseudoterminal endpoint is held by the process's
epoch in the process owner: a lane that installs it hands the kernel the hold, another lane reaches
it through its own image's owner request area (`installRelayedTerminals` in
`proc/tty/relayed.ts`), and the process's last close releases the hold once, from the lane that
installed it or through the page (`vfs/worker/kernel-endpoint-holds.ts`).

The thread launch waits for this item. A thread on its own lane adopts the main lane's stdio, so
until the rest lands, every exact spawn or exec from a non-main thread that carries a sibling's
pipe, terminal or host stream fails `ENOTSUP`. What remains:

- Exec and spawn carry a relayed pipe end or FIFO end by its kernel slot
  (`ResourceKind.ENDPOINT`). The kernel clones such a slot only when it relays the end by slot
  (`ProcessFdTable.relaysBySlot`): a pipe end whose ring the parent's table holds, or a FIFO end.
  It gives the child's or successor's table a ring reference of its own on a pipe end through the
  page map (`ProcessFdTable.inheritHolds`, `PipeRingRelay.reserve`); the relay keys each mapping by
  that reference's hold id, so the parent's close never unmaps the child's end. The child's lane
  adopts the slot through the relay (`DescriptorTable.adoptEndpoint`). A rolled-back exec successor
  releases its references. What still fails `ENOTSUP` is every unmappable endpoint: a relayed
  terminal, a synthetic file another lane opened and a host stream. A spawned child that imported a relayed end runs one lane and may fork.
  A Phase 1 fork child exits with its parent (`FsContextTable.release`), so it borrows the parent's
  ring references with its slot table (`FsContextTable.enterForkChild`), reserves none, and its
  close releases nothing; an ordinary fork with open pipes pays no relay trip. The fork child's
  exec successor may outlive the forking process, so it reserves its own references, only for the
  ends it keeps by slot: an exact exec's `sourceFds`, or a legacy exec's kernel slot resources
  (`StageContextRequest.endpointFds`), never an end its bindings carry by ring transfer. The kernel
  takes the sources before the first reservation and pins each description until its reservation
  is held, so a close of the parent's last slot meanwhile releases the parent's reference only
  after the child holds its own. A FIFO end keeps its reservation on the description, so a child,
  successor or fork child shares it and takes none. A page root's kernel
  context runs for no task (only a spawned child is bound to one, in
  `browser/process-broker/spawn-receipts.ts`), so a root's exec successor has no pid to reserve
  for and a root exec that carries a relayed end fails `ENOTSUP`. No root holds one until the
  thread launch below, which must bind each root's context to its task first.
- A child's relayed end pays an `ENDPOINT_IO` round trip per read or write. On Bun, a 1-byte or
  64-byte write followed by a read takes 24 to 25 µs relayed against 2.2 to 2.9 µs on a ring the
  lane maps itself (`tests/endpoint-relay-benchmark.ts`, 7 runs of 5000 rounds). That bounds a
  pipeline spawned from a non-main thread by the number of calls, not the bytes. A child that maps
  the ring itself, through the page, would remove it; measure the browsers first.
- Streams an embedder passes as a Worker's stdio (`WorkerExecutor.stdio`) and the `Wasi` callback
  terminal stay `ENOTSUP` for good; the default launcher uses neither.
- Every process Worker's bootstrap installs the pipe-end relay (`fs.relayedEndpoints()`) before
  guest code runs, so a FIFO open can adopt its end. No launcher installs the synthetic-file relay
  (`fs.relayedSyntheticFiles()`), `installRuntimeTerminals` or `installRelayedTerminals` yet,
  since every process still runs one lane. The thread launch admits each thread image with the
  owner's `ADMIT_THREAD` and installs all four on its lane's descriptor table: the pipe-end relay
  with the process directory's wake word, the guest's own stop check and a signal probe that sees
  only process-wide work (a fatal signal, a stop, a continue, an exec's quiesce), since a thread
  other than the main one takes no catchable signal; the synthetic-file relay, without which a
  thread's read of an `/etc/hosts` or `/etc/resolv.conf` descriptor its main thread opened finds no
  materializer and fails; the runtime terminals with the lane's own terminal output buffer; and
  the relayed terminals with the thread image's owner terminal transport. A `WorkerProcessClient`
  with an owner channel names its `SignalClaim`, and every non-main image's names
  `SignalClaim.PROCESS_WIDE`; the owner treats every image admitted by
  `ADMIT_THREAD` the same way, so a catchable signal stays pending for the main thread. A relayed end of a pipe from another root rechecks every 10 ms, since its
  ring notifies a word the lane cannot map.
- A lane releases a held endpoint itself after it claims the `RELEASE_HERE` reply of its close: a
  pipe end's ring reference or a terminal's hold. A thread Worker terminated between that claim and
  the release leaks a ring reference until its pid is revoked, which for a threaded exec is the
  successor's lifetime, and a terminal hold until the epoch ends. The thread launch's teardown
  must account for it, for example by terminating a thread only while it is outside a lane
  request and its reply handling.
- A retired thread image stays known to the owner until its requests settle, and in that window
  an exec transfer request naming it is still served. Threaded exec must refuse it, for example by
  checking `image.retired` in `handleTtyRetainTransfer`.
- A relayed end shares no fdflags with the holder, so `O_NONBLOCK` set in one lane does not apply
  in another.
- A kernel request for a pipe or cursor whose installer process is gone waits until no image of
  any root has a notice in flight, since the installer's root is no longer known. A root that keeps
  notices in flight then delays the answer, and the leak report of a retirement map with it.
  Remembering the root of each held endpoint's installer would bound the wait to that root.

Done when a lane in one Worker can read and write a pipe end, terminal or host stream whose stream
another Worker holds, and exec or spawn from that lane carries it, with a test that drives I/O both
ways. Pipe ends and FIFO ends meet this (`tests/endpoint-relay-waits.test.ts`,
`tests/endpoint-export.test.ts`, `tests/fifo-ends-across-processes.test.ts`).

## 4. An interruptible attach wait

A lane whose attach the kernel has not yet acknowledged waits for the acknowledgement on its first
slot read (`settleAttachSync`), and a signal cannot interrupt that wait. A thread lane attaches
while its process runs, so the thread launch makes the wait interruptible as other lane waits are.
