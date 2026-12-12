# Architecture and API notes

This page is the reference for the browser runtime's ownership, filesystem, process, pipe and
guest interfaces. For the mental model, read [How Waffle works](concepts.md). To build something,
start with [Getting started](getting-started.md).

## Package layers

`@waffle-os/runtime` exposes a focused set of public entry points, separating application APIs from adapter contracts and explicit non-Vite worker bundles:

| Entry point                         | Audience                  | Contents                                                                                                                                                                                                                                 |
| ----------------------------------- | ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@waffle-os/runtime`                | App                       | `createRuntime()`, `probeRuntimeSupport()`, `Runtime`, `RuntimeFilesystem`, `runtime.run()` / `runtime.spawn()`, `DurableWriteReceipt`, `VfsError`, shared-memory declarations                                                           |
| `@waffle-os/runtime/vite`           | Vite apps                 | `waffle()` Vite plugin (COOP/COEP/CORP including `304`, `optimizeDeps.exclude`, WebKit-safe single-file workers)                                                                                                                         |
| `@waffle-os/runtime/workspaces`     | App (landing / admin)     | `createWorkspacesApi`, workspace and archive types (zero `runtime.ts` imports)                                                                                                                                                           |
| `@waffle-os/runtime/programs`       | App & package authors     | `installPrograms`, `defineProgramPackage`, program catalog types                                                                                                                                                                         |
| `@waffle-os/runtime/preview`        | App                       | `PreviewRouter`, `createPreviewHostRelay`, preview message protocol                                                                                                                                                                      |
| `@waffle-os/runtime/preview/sw`     | App Service Worker        | `createPreviewServiceWorker`, `PreviewClient` (DOM-free)                                                                                                                                                                                 |
| `@waffle-os/runtime/network`        | Standalone net            | `loadNetworkModule`, standalone Rust `wasm32` network module loader, `NetConnect` types                                                                                                                                                  |
| `@waffle-os/runtime/adapter/host`   | Runtime adapters (page)   | `BrowserProcessBroker`, `ProcessSupervisor`, `RuntimeSupervisor`, `RuntimeTerminal`, `OpenTerminalOptions`, `prepareLinkPlan`, `linkedWorkerHooks`, `createPreview1Network`, shared-memory and filesystem host contracts |
| `@waffle-os/runtime/adapter/worker` | Runtime adapters (worker) | `bootstrap`, `preview1Executor`, `resolvePreview1Executor`, `Wasi`, `FilesystemClient`, `ProcessABI`, `WorkerProcessClient`, `SignalClaim`, pipe and terminal codecs                                                                     |
| `@waffle-os/runtime/adapter/net`    | Network adapters          | `NetHost`, `NetHelper`, `NetNamespace`, `createRing`, HTTP/1 parser and ring protocol                                                                                                                                                    |
| `@waffle-os/runtime/adapter/node`   | Node/Bun CLIs & tests     | `nodeWorkers()` for `createRuntime` on `worker_threads`, `Wasi`, `FilesystemClient`, `ProcessSupervisor`, `WorkerProcessBroker` (zero browser bytes)                                                                                                                 |
| `@waffle-os/runtime/workers/*`      | Non-Vite bundlers         | Explicit worker entries (`./workers/fs`, `./workers/preview1`, `./workers/notification`, `./workers/gpu`)                                                                                                                                |
| `@waffle-os/runtime/tooling`        | Build scripts             | `wasiBuildConfiguration`, `stageProgram`, `verifyWasiGuest`, `stripWasmNames`                                                                                                                                                            |

`stageProgram` optimizes and strips a program, and takes an optional `prepare` step that runs on
the stripped bytes. Waffle's own families pass a step that prepares each program at build time.
A family built without one ships stripped bytes, which the runtime instruments with its interrupt
rewriter when the program first loads.

Isolated test harnesses live under `@waffle-os/runtime/testing/*`. For program preload, on-demand installation, picks, and removal, see [Configure program loading](guides/configure-program-loading.md). See [Networking](network.md) for loopback TCP and relays.

## WASI adapter and filesystem contract

```ts
import { Wasi } from "@waffle-os/runtime/adapter/worker";

const wasi = new Wasi({
  args: ["program"],
  env: {},
  fs,
  preopens: { "/": "/" },
  stdout: (bytes) => output(bytes),
  stderr: (bytes) => errors(bytes),
  sleep,
});
const instance = new WebAssembly.Instance(module, wasi.imports(module));
const status = wasi.start(instance);
wasi.descriptors.dispose();
```

`FilesystemClient` is the worker adapter for the VFS kernel. The WASI adapter in `packages/waffle/vfs/wasi/adapter.ts` implements the `FileSystem` contract over synchronous guest lanes. Guest workers wait on shared-memory responses while the kernel worker handles requests.

## Process service

`ProcessSupervisor` from `./proc` owns process records and separate foreground/background job
records. Its injected launcher starts one worker per process; the supervisor never executes a
guest inline. `ExecutableRegistry` maps any executable name to a compiled module (or a cached
asynchronous loader) and an opaque guest-adapter key. The Bun adapter uses its existing slots
12–15, while the same worker bootstrap can execute an ordinary preview1 module.

The borrowed process service's `isIdleWorker(worker)` returns false. The service creates workers
only for a requested launch and retains no idle workers. The query exposes no worker references
or termination controls; process ownership and cleanup checks apply after the worker receives
its process request.

[Process image replacement](host-abi.md#process-image-replacement) keeps the PID and process lifetime while stopping the old Worker and memory ticket before admitting the next image.
The current request, cwd, descriptors and handle live on `ProcessRecord.image`; process identity, outcome and waiters stay on the record. Adapter `ProcessContext` fields retain their shape.

The process owner serves every spawn: guests request one through `ProcessABI`, Worker-side
callers through the blocking `WorkerProcessClient.spawn`, a page command root through
`publishHostSpawn`, and embedders through `runtime.spawn` or `runtime.run`. The owner commits the
child's directory row, then the page adopts it with `reserveAdmittedSpawn`, which takes the row's
identity, job and signal cells unchanged and snapshots argv/env/cwd; the broker then installs the
descriptors the owner staged (including nonstandard fds), and `start` asynchronously resolves the
module and launches the worker. The borrowed `RuntimeSupervisor` does not expose the adoption.
`ProcessIdentityAllocator` supplies monotonic ids in shared
memory so a blocked guest can reserve its pid before the page imports the service.
`wait` is nonblocking; `waitForExit` and `onChildExit` provide asynchronous completion.
Missing and non-runnable executables publish a typed `start-failed` outcome with
`ENOENT` or `EACCES`, separate from ordinary exits. Process outcomes preserve typed startup
failures; shell-facing status helpers may derive conventional 127 (missing) and 126 (not runnable)
values separately.

`WorkerProcessClient` and `WorkerProcessBroker` connect a worker's descriptor table to that same
supervisor. `createWorkerProcessTransport` reserves shared process identities; a spawn request retains
serialized capabilities before publishing to the owner. `WorkerDescriptorCodec` keeps the
transport independent of each resource implementation. `createFilesystemDescriptorCodec` transfers
file and directory capabilities with independent child pins and one shared open-file cursor, so
closing, unlinking or terminating the parent cannot invalidate an admitted child's descriptions.
Duplicate bindings retain their individual rights while sharing their original description.
Process-specific streams use `forProcess(pid)` once per description; their `revoke()` hook runs
before descriptor release and before `wait` or child-exit notification becomes observable.

The browser accepts an optional `runtimeProcess` transport in its run request. This path installs
all inherited bindings, including arbitrary fd numbers, before guest launch and shares the existing
supervisor with Bun subprocesses. Its codec and broker chunks remain lazy; ordinary Bun startup
does not load the generic ownership adapters. Startup failure releases the transferred capabilities.

Each process has per-signal default, ignored or handled dispositions. Signal numbers are
Linux `1..31` and `34..64`; `32` and `33` are invalid. Stop signals `19..22` (`SIGSTOP`,
`SIGTSTP`, `SIGTTIN`, `SIGTTOU`) and `SIGCONT` (`18`) drive the process owner's per-logical-process
stop state machine (`proc/owner/stop.ts`), parking every live execution row on its shared
`jobStop` control word until resumed by `SIGCONT` or terminated by `SIGKILL` and publishing
`WUNTRACED`/`WCONTINUED` state events to the parent. `SIGCHLD`, `SIGCONT`, `SIGURG` and
`SIGWINCH` default to no action on a running process (with `SIGCONT` still resuming a stopped
process and clearing pending stop signals). Other accepted signals immediately
select a signaled outcome (`128 + signal`) and revoke descriptors when no handler is registered. Ignored signals do nothing; handled signals set their own pending bit
without revoking the guest, whose ordinary `exit` retains its code. Registration and removal are
synchronous, including restoring the default when the last listener is removed. Distinct pending
signals cannot overwrite one another; repeated instances of one signal may coalesce. Removing a
pending handler to default applies that default immediately; ignoring it clears the pending bit.
The shared interrupt word is a wake hint, not the authoritative queue. `observeSignal` adopts a
request already published by a guest without publishing it again. Worker requests with
`runtimeProcess` supply authoritative readiness automatically. Executors with their own
`interrupt`, `requestedSignal` or `signal` adapter must provide a nonconsuming
`interruptPending(): boolean` callback; bootstrap rejects a missing callback before setup.
The callback, not a stale wake hint, determines preview1 poll interruption.

The preview1 adapter exposes `runtime_proc.signal(sig, mode)` for registration and self-signals,
`runtime_proc.interrupted()` for dequeue, and `runtime_proc.default_signal(sig)` for an explicit
default action. Bun uses optional host slot 18 and pumps handled signals during event-loop turns;
listener registration alone does not keep a guest alive. SIGKILL always records 137 and revokes
immediately, then requests termination; it cannot be caught or ignored. Late worker messages cannot
change a selected outcome. Guest and supervisor completion compete for one shared atomic terminal
result, so startup failure racing termination cannot leave their waits with different statuses.
The result also distinguishes ordinary exit 143 from the default SIGTERM action.
There are no escalation timers. `killJob` addresses the job namespace, including descendants in
that job but not unrelated background jobs.

Revocation hooks connect logical process death to host capabilities. Filesystem revocation is
not proof of physical teardown: an exit acknowledgement or the filesystem's admission fence
must prove host critical sections quiescent before reaping and physical termination.
Each process has fresh interrupt/revocation/transport buffers;
killed buffers are never assigned to another process. The broker creates a fresh worker only
when a process launches. A consumer that launches its own root worker requests a fresh worker
with `takeWorker(url)` and owns its termination. Each worker runs at most one process;
broker-launched workers follow the existing quiescence and termination path. The registry caches
compiled modules per registration, and source registrations share a bounded content cache.

The generic service's registry, process table and supervisor are dynamically imported on first
spawn. Small identity, typed-outcome and signal-state leaves are available earlier for synchronous
root control; importing them must not pull in the service barrel. The bundle gate checks both this
boundary and the approximately 1 KiB compressed first-spawn stub. Bun's existing pipe/slot transport
is measured separately and remains available alongside the lazy generic process adapters.
Source-backed program registrations compile through Waffle's interrupt rewriter, which inserts
checkpoints for CPU-bound WebAssembly, including standard SIMD guests. Source bytes the page
registers with a prepared receipt were instrumented at build time and skip the rewriter; the
receipt pins the bytes, and that they carry the checkpoints is the page's claim. Precompiled
modules require `cooperative: true` from their adapter instead. Handled signals dispatch during cooperative event-loop turns; unhandled default
actions select their outcomes immediately. See [the host ABI](host-abi.md) for executable-entry
and interrupt contracts.

The loader keeps active producers separate from completed module retention. A source hash and
rewrite profile identify one producer until it settles, even when completed entries are evicted.
Failures reach all joined callers unchanged and release the producer before an explicit retry.
Process cancellation does not cancel shared compilation. Registrations and preloads retain their
own module references independently of this cache, and every instance gets fresh state.

Completed retention uses least-recently-used order, up to 16 modules and 192 MiB of original
source bytes. Entries idle for five minutes expire on the next lookup or settlement, without
timers. A module larger than the retention budget can still compile and serve concurrent callers,
but is not retained. An unavailable diagnostic clock skips retention. Count and byte limits still
apply without a clock.

Active producers have a separate admission limit of 32 hashes and 192 MiB of source bytes.
Existing producers and completed hits remain joinable at that limit; a new distinct load fails
with `RangeError` and may be explicitly retried after settlement. A single source over the active
byte limit is rejected before copying or hashing. These starting byte and active-count limits
reuse the existing admitted-store budgets, rather than another runtime's defaults. The existing
empty, tick and loop admission fixtures check reuse and accounting; they do not establish optimal
limits for large applications. `waffle:program:cache` measures report producer, join, hit, refusal
and settlement decisions with active and retained source-byte counts.

These source-byte counts are policy weights, not engine or JIT memory measurements. They exclude
temporary per-caller hashing snapshots, rewritten output, pending persistence and module references
held by registrations. Hashing must finish before a caller can join a producer at the admission
limit. The cache does not bound total page memory or revoke modules held by consumers.

The loader can reuse admitted bytes across pages through Cache Storage. Keys bind the source
hash, profile, rewriter revision and admission policy. The opt-in Wafflify path also keys by
tool revision and stores a checksummed receipt with the Wasm bytes. Custom driver URLs use
only the in-memory cache.

A hit streams the stored response while verifying its body. A miss uses the normal rewrite and
compile path. Checksums detect corruption. A same-origin writer can replace both bytes and
checksums, so the store requires a trusted app writer. Stored bytes carry no instance or
runtime authority. A hit saves admission work. The engine still controls machine code reuse,
and the loader still reads the original source before compiling.
Source, digest, admission, store and compile measures separate those costs without changing
source errors or the lazy compiler import.

The store trims writes to 32 entries, at most 48 MiB per entry and 192 MiB total. This realm
serializes writes and eviction; independent tabs may trim concurrently. These storage limits
are not a whole-process memory bound. Clearing admitted entries forces later pages to repeat
admission. Clearing storage does not revoke existing in-memory modules. Between runs, clear
only Waffle's admitted-byte caches:

```ts
for (const name of await caches.keys()) {
  if (name.startsWith("waffle-admitted:")) await caches.delete(name);
}
```

## Registration leases

`Runtime.registerAdapter(name, launcher)` and `Runtime.registerProgram(name, definition)`
capture the exact launcher registration with each program. A later registration under the
same adapter name does not replace a resolved or running program's launcher.

`Runtime.registerHostAdapter(name, launcher)` is a trusted owner's promise that its own
image runs host work only. Register a program with that adapter to make it eligible as
the target of a sole-member shared caller's [exec](host-abi.md#process-image-replacement). Its borrowed
`HostProcessService` omits `takeWorker`; image admission also rejects its own `launchWorker`
and group requests, including the typed-thread path. Ordinary phase children remain
available. The runtime cannot prevent arbitrary global host JavaScript from bypassing its
own ownership promise. Do not give this registration capability or process context to guests.

`Runtime.registerAdapter(name, launcher)` and `Runtime.registerProgram(name, definition)`
return unregister functions. Call the function to remove that exact registration; repeated
calls and calls after `Runtime.dispose()` do nothing. Active duplicate names still reject:
release a registration before replacing it. An old lease never removes its replacement,
even when the same launcher function is registered again. Removing a program prevents future
lookups; removing an adapter prevents new programs from registering through that name. Neither operation
stops running processes or changes a launcher already accepted for an in-flight process.
Registration and removal do not activate the process service or load program sources.

### Executable paths and filesystem visibility

The page runtime requires an absolute, canonical program path, such as `/bin/bun`.
Bare names (`bun`), dot segments and repeated or trailing slashes reject immediately with
an explanatory `TypeError`. Registrants create the corresponding regular file separately;
registration does not write, replace or remove filesystem entries. A small marker file is enough:
program loading still comes from the registered source or module, not the marker's contents.

```ts
await runtime.filesystem.writeFile("/bin/bun", "registered executable\n", { mode: 0o755 });
const unregister = runtime.registerProgram("/bin/bun", {
  adapter: "bun:quickjs",
  module,
  cooperative: true,
});
```

Pass `{ exclusive: true, mode: 0o755 }` as the third argument when a host must create an
executable file without clobbering an existing file or directory. The check and creation are one
filesystem operation; existing paths reject with Waffle's `EEXIST` filesystem error. Ordinary
writes default to mode `0o644` on creation and preserve existing mode and owner on overwrite.

```ts
await runtime.filesystem.writeFile("/bin/bun", "registered executable\n", {
  exclusive: true,
  mode: 0o755,
});
```

This makes filesystem inspection, a shell's `$PATH` search and process admission agree on the
same file revision. The shell searches `$PATH`; Waffle's spawn does not. Spawn resolves its
executable relative to the request's snapshotted `cwd`, checks execute permission and mount
`noexec` inside the VFS kernel, and pins an immutable executable revision lease `(fileIdentity,
contentVersion)` before dispatching. A missing intermediate cannot be canceled by a later `..`; a
regular file used as a directory or given a trailing slash produces `ENOTDIR` (shell status 126).
Absolute page paths treat the parent of `/` as `/`, without weakening the separate
capability-relative WASI resolver. A missing file produces `ENOENT` (shell status 127).
A directory, a non-executable regular file, or a file on a `noexec` mount produces `EACCES`
(shell status 126); directory diagnostics explicitly identify the directory. Registered programs bind
to the verified `(fileIdentity, contentVersion)` of their installed or written file, so deleting,
replacing, or overwriting that file drops the binding. Unbound executable regular files dispatch by
content: `\0asm` binaries run on the built-in Preview 1 launcher after static ABI validation,
`#!` scripts resolve their interpreter up to depth 4, and other formats fail with `ENOEXEC`.
Releasing a registration leaves its file untouched, so an existing unregistered marker fails with
`ENOEXEC` (or `EACCES` under restricted `CommandPrograms`) rather than `ENOENT`.

The low-level `ExecutableRegistry` remains usable in standalone opaque-name mode when constructed
without a VFS provider. Supplying a `VfsExecutableProvider` enables the same linearized revision
lease, binding store, and content-based admission used by the page runtime. `check(name, cwd)`
applies these same live admission rules via an unpinned probe without loading or compiling a module;
`resolve` acquires a fresh lease on each spawn. Executable admission orders earlier queued
filesystem mutations without being rejected by unrelated failed mutations; each mutation promise
owns its own rejection.

## Guest executor extensions

`bootstrap(request, executor, host?)` from `@waffle-os/runtime/adapter/worker` creates a worker-local
`Wasi`; it never creates another page runtime. `WorkerExecutor` keeps guest-specific policy
outside Waffle. Its optional hooks run in this order:

[Worker memory samples](worker-memory.md) describes actual allocation samples and their physical cleanup lifetime through `ProcessService.workerMemory()`.

1. `setup(context)` receives the request, filesystem client, signal state and helpers.
2. `namespaces(context)` returns extra `WebAssembly.Imports` namespaces for the linker.
   `runtime_proc` remains Waffle-owned; an extension cannot replace it here.
3. `beforeBindings({ wasi, ...context })` runs after default stdio and preopens are created,
   but before inherited descriptors are installed. Incoming targets are already reserved for
   preopen placement; the hook can release unused default stdio.
4. `imports(imports, { wasi, ...context })` runs after descriptor binding and linking, before
   instantiation. Mutate the object and return nothing, or return a replacement import object.
   Supply extra namespaces in `namespaces`, since linking rejects unknown imports first.
   Imported memory must remain the same object: replacing it throws before instantiation,
   because WASI already binds its memory views for the module's Wasm start section.
5. `instantiated({ wasi, instance, ...context })` sees the bound descriptors and instantiated
   module. `run` receives the same context after preview1 `_start` returns or exits.

A hook that calls `context.finish` ends bootstrap immediately after that hook returns;
no subsequent hook or guest entry point runs. Supplied stdio is owned from bootstrap entry,
including setup/link failures, and is closed before any cleanup acknowledgement.

**Preopen discovery:** inherited descriptor numbers are reserved before constructing WASI.
Each preopen takes the lowest free descriptor starting at 3: root is normally fd 3, or fd 4
when fd 3 is inherited. Sparse high targets do not move root above them. Inherited bindings
keep their requested numbers. Unpatched wasi-libc stops discovery at the first non-preopen;
guests that inherit fd 3 must use [Waffle's patched libc scan](wasi-libc.md). Direct `Wasi`
callers pass incoming targets as `reservedFds` before installing them.

`spawnData()` runs for each actual spawn under filesystem transfer admission. It returns
structured-cloneable, guest-specific metadata; `filesystem` and `pipeRegistry` are reserved
and overwritten with the runtime's authoritative capabilities. Metadata is not implicitly
copied from the parent: allocate any per-process admission state afresh in this hook.
Pipes retain their bounded defaults: 64 KiB capacity, 16 writers and 16 readers.

Interactive host terminals are opened on the runtime via `runtime.openTerminal({ cols, rows })`
and attached to commands with `runtime.spawn(executable, args, { terminal: tty })`. The process
owner runs one `TtyController` and POSIX line discipline per runtime root; host `write()`,
`writable()`, pull-based `output`, `resize()`, and `close()` talk directly to that owner while
the spawned command starts as a new session leader with the PTY slave on its standard descriptors.

`context.post("stdout" | "stderr", bytes)` writes through the **current** fd1 or fd2 after
Wasi creation, not a startup snapshot. File writes preserve append and shared offsets;
pipe and terminal writes use blocking stream I/O and return `true` only for a complete
write. A closed or directory fd returns `false`. Default terminal destinations still post
to the host directly, so aliases of those destinations do not follow unrelated redirects.
During `setup`, before Wasi exists, `post` uses the supplied stdio or host callback.

### Host terminal output

A non-interactive command writes captured stdout and stderr to the root's host destination. Workers that
`launchWorker` starts write it into a bounded buffer the page drains, so they behave like a
TTY: a blocking write waits for room, an immediate write returns the exact prefix it accepted
or `AGAIN`, and nothing is dropped or counted as written before it was accepted. A pending
signal ends a blocking write with its accepted prefix, or `EINTR` before any. Before the exit
becomes visible to a parent, the Worker waits until the page has delivered every byte, so a
shell prompt cannot overtake a child's last output.

The root chooses its destination when it calls `adoptRuntimeRoot`:

```ts
await service.adoptRuntimeRoot(root, {
  // Accept a prefix of `data` and return its length, from 0 to data.length.
  tryOutput: (fd, data) => terminal.tryWrite(fd, data),
});
// After the display reads from a full terminal:
service.outputDrained(root.pid);
```

A short count keeps the rest buffered and holds the writer until `outputDrained(rootPid)`.
`output(fd, data)` remains for destinations that take every byte. The two are exclusive. A
call to `outputDrained` from inside `tryOutput` joins the delivery already running; the count
that `tryOutput` returns decides it, so it cannot loop.

Each Worker writes its own buffer, and the page keeps their writes in order: each record takes
the next value of one 32-bit word every Worker of the root maps, and the page delivers the
records published below that word's current value, oldest first. A write that returned before
another began comes out first, so a thread's output precedes what its joiner prints after it.
Writes in progress at once may come out in either order, and a Worker that stopped mid-write
leaves a number the page passes over rather than waits for. A record the destination took only
part of holds back every later record until `outputDrained`. Every record a writer holds unread
fits in the root's budget, so an honest record's number is never more than the budget in 8-byte
headers (8192 at 64 KiB) after the word. A head record farther after the word than that is
delivered at once in buffer order instead of waiting, and one before it by any distance is
delivered in order already. So a forged number, or the shared word moved far, holds back no
Worker's output. Moving the word back by less than that is different: the heads after it are held
until the root's writers take that many numbers, which they may never do once the budget fills, so
one such move can stall the root's terminal output for good. Only a Worker that can write the
runtime's private order word can do that, and private authority already keeps the word from guest
code.

Accepted bytes belong to the root's terminal, not to the process that wrote them. All writers
under one root share one 64 KiB budget, headers included. A writer stores bytes only with
credit the page granted it, and asks for more when it runs out; idle writers give unused
credit back. When a Worker stops, by exit, kill, revocation or disposal, its unused credit
returns, and the bytes it was told it wrote move from its shared buffer into page memory of
exactly their size. They are still delivered, in order, and still count against the root's
budget, so later writers wait for credit instead of taking new storage. Memory per root is
therefore one budget of accepted output, plus one 64 KiB buffer per live Worker. Accepted
bytes are discarded only when the root itself retires undelivered; that is reported through
the broker's `onError`.

A Worker started outside `launchWorker` has no such buffer: its host terminal output is posted
as `stdout` and `stderr` messages, and that host takes every byte.

Adapter cleanup uses the existing lifecycle, not an extra worker-stop hook. Register a
`ProcessController` with the browser process service's `registerController(pid, controller)`:
`revoke` freezes adapter work, and `quiesce` fences its admitted critical sections. The broker
joins that fence with its own filesystem fence; the callback need not use borrowed runtime
filesystem methods (which are unavailable during disposal). A worker exit acknowledgement
can skip the filesystem-release wait, **never the adapter fence**. Normal exit, startup
failure, worker errors, kill and disposal all fence before physical worker termination or
exit confirmation. Rejected fences retain resources rather than claiming safe completion.
Non-root child controllers retire after physical stop, or after confirmed construction
failure when no worker exists. `Runtime.retainConsumer({ filesystem, revoke, stop })` owns
page-disposal cleanup for external consumers; release that lease from the worker launcher's
`cleanup` callback on normal completion. Neither physical termination alone nor a logical
exit proves quiescence. These extensions do not load process-service chunks or allocate
extension state before a worker is actually spawned.

## Process-owned pipes

`PipeController` owns a bounded pipe with one single-producer ring per writing process.
`retain(pid, "read" | "write")` creates a process endpoint; dup aliases share that endpoint,
while `forProcess(pid)` reserves an independent process lifetime before spawn returns.
`tryRead`/`tryWrite` are nonblocking; the stream `read`/`write` methods wait on shared readiness
notifications for preview1 hosts. Closing the last writer produces EOF after committed data
is drained; closing the last reader produces EPIPE.

`PipePublicationRegistry` supplies canonical publication and read-lease cursors. Authorized host
code marks a process revoked before freezing its linked cursors and exposing its exit. Cursor
allocation links a new cell and then rechecks revocation before admitting the endpoint, so growth
cannot escape a concurrent kill. Guest WASM never receives this control memory. A stopped
producer cannot publish past that frozen watermark. Each ring also counts synchronous mutations
in a finite slot incarnation. Reuse advances that incarnation only at zero active sections;
stale endpoint writes, closes and pid revocation cannot change its replacement. A Worker
terminated inside a section leaves the slot quarantined rather than permitting unsafe reuse.
Raw buffers remain private runtime authority, not a guest corruption sandbox.

Ring storage is paged, the way Linux backs a pipe with `pipe_buffer` pages. Each ring keeps its
full virtual capacity (65,536 bytes and 1,024 write records by default), but its page table maps
4 KiB payload pages and 64-record pages only for data that is not yet read. A consumer frees a
page once its cursor passes the page's end; the producer maps a page, or retags the previous
lap's page, before copying into it. One shared pool per pipe holds a full ring's worth of pages
plus two that only relay deliveries may take. Every writer slot also owns two private pages of
each kind, so a writer can always write `PIPE_BUF` bytes once its own data is read, whatever
other writers, or a Worker stopped mid-write, still hold. Readers copy committed bytes before
their consuming CAS, so a reader that loses a race to a freed page discards what it copied.

Every page outside a ring's unread window is free. Normal reads and writes keep that true as
they go; one sweep restores it wherever a path can stop halfway: a write that fails to
publish, a reader stopped between its consuming CAS and its page release, or a slot reused
before the relay saw it drain. Without a fence the sweep frees only pages an earlier lap left
behind, which a producer can only retag by CAS on the same entry; an exhausted pool runs it over
every ring. With a fence (the ring's own producer, the relay on a delivery ring it owns, or a
slot reclaim after its incarnation advanced) it frees every page that holds no unread data.
Any sweep that frees a page wakes waiting endpoints. Each page-table entry is one 64-bit word
holding the physical page and a lap counter as wide as the cursor, so a reused entry cannot
repeat its value inside the 4 GiB cursor wrap. An unfenced sweep judges each entry against a
consumer cursor read after the entry, so it never frees a mapping newer than its cursor.

Named pause points between the atomic steps (a no-op in production) let
`tests/pipe-interleave-matrix.test.ts` pause the page or a guest realm at every step while
another party runs, then audit the page invariant and wakes after each step.

The default pipe retains one fixed 266,048-byte buffer (it was 2,622,760 bytes with a dedicated
ring per slot) and admits 16 simultaneous writing processes and 16 reading processes. A
four-stage pipeline's three pipes reserve 798,144 bytes. Closed writer rings can append new owners after unread
committed records, preserving tickets, record pins and cursor counters. Reader rings must be
fully drained or recovered by the relay before reuse. Reclaiming a direct reader switches to
relay mode before publishing its replacement. Fresh slots are preferred. Each slot permits
8,388,607 reuses without wrapping; active, quarantined or incarnation-exhausted slots consume
capacity. Saturation returns ENFILE (41), independently of payload backpressure (EAGAIN).

Without a publication registry, reclaimed slots do not retain historical revoked-pid tombstones:
a direct host retain of that old pid can create a new endpoint. Production enrolls unique child
pids in the registry, which permanently refuses collected identities. Retained old endpoints
still fail their incarnation check.

Registry cells are 16 bytes each (an epoch word, the owner pid and the cursor) in a growable
shared buffer, and they are reused. A ring that maps a cell holds it, and so does every
operation that changes the cursor, from its load to its compare-and-swap; loads outside a hold
are checked against the cell's reuse tag afterwards. A cell returns to a free stack, with its
tag advanced, when its last hold drops: when a reclaimed slot maps a new cell, or when the
pipe retires because no slot is live. A retained view or stale endpoint therefore never acts
on another pipe's cursor. A Worker that dies holding a cell keeps only that cell. Each cell can
be reused 32,767 times before it retires, so a root's lifetime capacity is about 2^31 cell
uses. Revocation scans the allocated cells for the owner pid.
Defaults allocate and declare 1,056,784 bytes: 65,536 cells plus 1,024 owner rows. An explicit
maximum is at most 65,536 cells. The optional host allocator receives both exact sizes before
construction so page owners can account for the declared backing. A simple same-process pipe
uses four cells while it lives. A fresh direct writer uses a publication cell and a
reader-lease cell; a reclaimed writer maps one new publication cell and returns the old one.
Each fresh or reclaimed reader maps two cells. Cells remain shared with all other service uses.
`PipeOptions.allocateShared(length)` supplies a realm-local allocator for fixed pipe backing,
a locally created wake, endpoint lifetimes and new description flags. Attached handles reuse
existing backing without charging it again; their later endpoint controls use the receiving
realm's allocator. `attachPipeEndpoint` and `attachPipeController` accept that allocator in
private options, as do worker host, broker and codec construction. No function crosses the
cloneable wire handle. Inherited descriptions share flags and allocate only a new lifetime.
The hook provides accounting, not a nominal allowance, refund policy or lifetime ledger.

The separate process directory supports 1,024 simultaneously enrolled processes; collected
process rows can be reused. Exhausting either bound returns WASI ENFILE (41). `cellsPerProcess` is an initial-size hint, not a cap.

A completed write precedes any write that begins later in another process. Writes of at most
4 KiB remain contiguous across short reads; deliberately tiny pipes use their capacity as the
atomic-write bound. Bounded record metadata participates in publication and backpressure.
A single reader consumes rings directly. Multiple reading processes use one supervisor-owned
relay rather than contending on a guest-held shared lock. Readiness does not reserve bytes;
unread deliveries can be recovered from an idle, closed or killed reader. Relay work yields
between bounded batches so kill and exit messages cannot be starved by continuous traffic.
A relay reader's readiness sums the writer rings, the relay's staged chunk and the delivery
rings. The supervisor brackets each move between them (staging, delivery, recovery) with a
generation word. A reader that finds a move in progress waits on that word until the move ends,
then scans again, so it never counts the same bytes twice and a zero-timeout poll still sees a
delivery it can read. Moves are short, synchronous and never wait on a reader. A thread that
cannot block (a browser page) spins instead, and a page-side reader shares the supervisor's
thread, so it never finds a move in progress. A supervisor that dies inside a move leaves the word
odd; once the host disposes the pipe, which notifies the word, a waiting reader returns the closed
endpoint's readiness.

Header byte 44 holds the pipe layout version. A new pipe is stamped with it, and every attach
(host controller, worker controller or endpoint) refuses a buffer with another version or too
few bytes, naming both layouts. A host and a prebundled worker share pipe buffers directly, so
they must use the same `@waffle-os/runtime` version.

`WorkerPipeHost` creates pipes and composes endpoint transfer with other descriptor codecs.
`WorkerPipeBroker` attaches each pipe once using its stable identity and retires its controller
only after every endpoint lifetime is closed or revoked, including pending transfers. Readers
may still drain data after writer EOF. Worker-created controllers use manual relay mode; only
a responsive controller starts the automatic relay.

### Process admission diagnostics

Pass `onProcessAdmission` to `createRuntime` to observe child admission without console logging:

```ts
import { createRuntime, type ProcessAdmissionEvent } from "@waffle-os/runtime";

const admissions: ProcessAdmissionEvent[] = [];
const runtime = createRuntime({
  onProcessAdmission(event) {
    if (admissions.length === 256) admissions.shift();
    admissions.push(event);
  },
});
```

Each frozen event contains `pid`, `parentPid`, `job`, `stage`, and an optional stable `reason`.
Transport-backed events also include `directory`, an opaque shared-directory identity string;
PID and directory together distinguish independent transport namespaces. Direct-supervisor
launches may omit it. No buffers, arguments, environment variables, or error messages are included. The consumer owns history
and its size limit. The runtime retains none, and work without an observer avoids event allocation.
Observers must not reenter process control; thrown exceptions and rejected async returns are ignored.

`received` precedes the browser's sender guards, followed by `queued`, `reserved`, `bound`, and
`starting` for an accepted transfer. A reservation or start request is **not** proof of launch:
`launching` marks the launch attempt, which can still fail or be refused before the adapter runs,
and `launched` means the adapter returned its process handle.
`skipped` with `preselected-exit`, `preselected-signal` or `preselected-start-failed` identifies an outcome already selected
when admission requests startup. A cancellation during module resolution may leave history at
`starting`. These events describe admission, not process exit or teardown.
`rejected` reasons distinguish unknown, revoked, or signaled senders, a wrong sender, a missing
parent or mismatched directory, disposal, activation, reservation, binding, and startup failures.
`dropped` means a duplicate/already-registered transfer did not acquire a second resource lifetime.
External rejection uses `external-rejection` unless the caller supplies a more specific reason.
Lower-level `BrowserProcessBroker` and `WorkerProcessBroker` expose the same observer through
`onProcessAdmission` and `onAdmission` options respectively. The standalone transport broker
reports only transport admission; its host owns adapter launch and startup-failure diagnostics.

## Guest process ABI

`ProcessABI` is exported from `@waffle-os/runtime/adapter/worker`. Install its `imports` as the
`runtime_proc` namespace alongside preview1, using the same `wasi.descriptors` table and memory.
The browser loads this adapter lazily for modules importing the extended process interface;
`adapter: "preview1"` runs a generic WASI executable without Bun's slot adapter. Existing Bun
slots and the signal-only preview1 path remain available.

Every guest ABI call is nonblocking except `poll`, blocking `wait_job`, `exec_access`, and regular-file `read`
and `write`, which wait on the process's VFS lane or broker completion cell. See
[the host ABI reference](host-abi.md) for the full contract and startup-result error table. Descriptor I/O returns a byte count, zero for EOF or
zero-length I/O, or a negative WASI errno; a partial write is permitted. EAGAIN is -6 and EPIPE
is -64. Spawn reserves inherited capabilities before returning the child PID.

| Import                                                       | Contract                                                                                                                                                                                                                                                 |
| ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `spawn(ptr, len)`                                            | UTF-8 JSON `{ executable, argv, env, cwd, job, fds: [{ child, parent }] }`; job 0 creates a foreground job, -1 creates a background job, and a positive value joins an existing job. Returns PID or negative errno.                                      |
| `exec_access(path_ptr, path_len, cwd_ptr, cwd_len)`          | Synchronously checks whether UTF-8 `path` is admissible for execution from `cwd` (`""` for live kernel cwd or absolute `/...`), returning `0` or a negative WASI errno (`-ENOENT`, `-EACCES`, `-ENOTDIR`, `-ELOOP`, `-ENOEXEC`, `-EINTR`, `-EAGAIN`, `-ENOTSUP`). Never loads a module or allocates descriptors. |
| `pipe(out)`                                                  | Writes two little-endian u32 fds, reader then writer; returns 0.                                                                                                                                                                                         |
| `dup(fd)`                                                    | Returns a new fd sharing the open description and offset. Use preview1 `fd_close` to close either binding.                                                                                                                                               |
| `read(fd, ptr, len)`, `write(fd, ptr, len)`                  | Use the same fd namespace as preview1. Regular files make one synchronous VFS lane call at the descriptor's shared offset and advance it by the bytes moved. Streams use their immediate `tryRead`/`tryWrite`; a terminal without them returns `EAGAIN`. |
| `start_status(pid)`                                          | Returns 0 once executable entry is committed, `-EAGAIN` while startup is pending, a positive WASI startup errno on failure, or `-ECANCELED` if cancellation prevented entry. Does not consume the child.                                                 |
| `wait(pid, out)`                                             | Returns 0 and writes u32 kind (0 exited, 1 signaled, 2 start-failed), then i32 exit code, signal number or positive WASI startup errno respectively; returns `-EAGAIN` before confirmed cleanup.                                                         |
| `wait_job(job, flags, out)`                                  | Writes the same eight-byte typed result as `wait`; flags 0 blocks until completion, flags 1 returns `-EAGAIN` while pending.                                                                                                                             |
| `kill(pid, sig)`, `kill_job(job, sig)`, `probe_process(pid)` | Return 0 or negative errno. PID targets require self/ancestor authority; a job requires its exact owner; `probe_process` probes by logical PID `P` with no side effects.                                                                                 |
| `job_of(pid)`                                                | Returns the job ID or negative errno. PID 0 selects the caller. Ordinary Bun children explicitly join `job_of(0)`; detached children create a new job with selector 0.                                                                                   |
| `poll(subs, count, timeout_ms, out)`                         | Returns event count; 0 on timeout or a pending signal. Timeout -1 has no deadline.                                                                                                                                                                       |
| `interrupted()`, `signal(sig, mode)`, `default_signal(sig)`  | Share the signal queue and dispositions. Errors use negative WASI errno: EINVAL -28, ENOTSUP -58, unavailable adapter ENOSYS -52. Terminating defaults unwind with `ProcessSignalExit`; ignored defaults return 0.                                       |

Poll subscriptions are 16 bytes: u32 kind, u32 id, u64 userdata. Output events are 16 bytes:
u64 userdata, u32 kind, u32 flags. All fields are little-endian. Kinds are readable fd (0),
writable fd (1), child exit (2), filesystem completion (3), job completion (4), and child
startup (6); kind 5 is retired (`-EINVAL`). Flag bit 0 means hangup. In-flight Worker
`exec_access` VFS queries are bounded to 8 per process and aborted on revocation or disposal.
Signals wake poll without being consumed. Pipe publication notifies a shared readiness sequence;
independent signal, local child and filesystem sources are also rescanned within 10 ms until
all publishers guarantee the same wake address. The wait hook receives the sequence observed
before scanning, preserving publications that race the scan. Terminal adapters must expose
`tryRead`/`tryWrite` for directions that are safe to call without blocking; the ABI never calls
a preview1 blocking stdin callback accidentally.

## Shared filesystem service

`SharedFilesystem` owns the VFS kernel worker and exposes asynchronous page operations. The worker owns `VfsEngine`, the lane supervisor, dispatcher, and mounted drivers. Guest WASI calls use shared-memory lanes; the page uses the worker host client. The default root is tmpfs, with tmpfs at `/run`, procfs at `/proc`, and devfs at `/dev`.

Each VFS identity has one lane, and a lane carries one guest client at a time. `connect(identity)` on an identity that is already connected replaces the previous connection: the kernel retires and interrupts the previous attachment, joins its in-flight kernel task, and only then acknowledges the replacement so the new guest cannot publish or ring the lane before handoff finishes. The caller must ensure the previous client is gone or terminated first: `VfsGuestClient.close()` closes only its doorbell port and does not cancel an async call still running in JavaScript, which shares the same lane memory and could observe the replacement's traffic. A request left parked in the kernel by the departed client is interrupted during handoff and receives no reply.

Set `filesystem.storage` to `"indexeddb"` or `"opfs"` for a diskfs root, or to `"auto"` to select an available persistent backend. OPFS uses a separate I/O worker for synchronous access handles. Persistent workspaces use a cross-tab writer lease. See [Filesystem storage](vfs.md) and [Startup observation](runtime-startup.md).

## Lazy network implementation

`runtime.network()` owns one separate Rust WASM instance through its namespace. Core and process loading do not load this module. Browser helpers retain virtual-only transport and unchanged rings. Native embedders wire the Waffle-owned OS adapter explicitly. See [ADR 005](adr/005-lazy-rust-wasm-network.md).

## GPU service reader lifetime

Each activated display service owns one fresh 64-byte counted admission allocation. The page
installs it before sending any open. A command reader admits the complete physical ring read,
including padding, exceptions and tail stores. Scheduler visits and later native callbacks enter
again. No admitted section spans a promise or task.

Service failure closes that exact service's reader admission synchronously. The page selects
original transport terminals, joins all admitted sections, then settles those same controls
again before requesting termination. `Worker.terminate()` is a separate cleanup request.
An abandoned admitted section leaves retirement pending. A failed join or stop keeps the Runtime,
allocator and singleton guard owned. Replacement GPU activation waits for successful old-service
bookkeeping and uses new grants and surfaces.

Healthy Runtime suspension instead closes new display admission synchronously and revokes every
grant through normal cooperative cleanup. It awaits their actual acknowledgements before closing
and joining the service reader allocation and requesting termination. A missing acknowledgement
leaves shutdown pending, without a timeout or termination shortcut.

Normal grant revocation keeps peer admission open. Its irreversible local lease rejects new
frames immediately. The service queues cleanup after all active callback frames return, then
queues a separate acknowledgement. A reentrant native map fill may finish its admitted copy before
that boundary. Neither reentry nor a microtask acknowledges retirement inline. Cleanup errors
remain retained.

Visible canvases belong to the service surface lifetime, not the carrying grant. The page sends
an ordered private ID registration before the first canvas transfer, without activating a service
when a surface is merely created. A retired grant may deliver that registered canvas under service
admission, but cannot inspect or reopen its old command controls. Surface disposal invalidates the
identity immediately and retains any in-flight attachment until its returned native context is
cleaned up. Pending and visible entries share the existing bounded owner; no disposed-ID history
or new shared allocation supplies authority. Cleanup failures retain their actual resources.

Reader quiescence does not prove that aliases or native memory have been reclaimed. Before
transferring a graphics-bearing launch, the broker binds its exact ticket to the original grant.
The ticket retains all that launch's control allocation charges conservatively. The original
allocation receipt is the sole charging route; receiving a different clone in an open adds no
charge. An allocation-only listener captures the old ticket independently of child/root maps and
ordinary message handlers, and survives Runtime disposal. The default unbounded path keeps each
original receipt holder as non-refundable debt. The bounded path retains its existing aggregate
consumed debt. Page-created original controls and known service exposures stay rooted through page
destruction. No guest connection contains the fence, ticket, retention token or join proof.
