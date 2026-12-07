# Shared-memory reservations

Every page runtime records its shared backing in one page-wide reservation ledger. The default policy records each holder without enforcing a page-wide budget. Individual allocations remain subject to runtime and browser limits. Startup does not probe, read `navigator`, create a measurement Worker or await classification.

```ts
import { createRuntime } from "@waffle-os/runtime";

const runtime = createRuntime();
```

## Size for Safari

Safari, especially on iOS, reserves the whole `maxByteLength` of a growable `SharedArrayBuffer` and the whole maximum of a shared WebAssembly memory when it is constructed. A zero initial length is not zero cost. So do not create growable backing ahead of the data it will hold, and count the full declared maximum against the iPhone reservation budget, never `byteLength` or the initial pages. This is a budgeting rule for new code, not an explanation of any particular past failure.

On WebKit a terminated Worker still parked in an untimed native wait can keep shared backing reserved. [Memory groups](memory-groups.md#lifetime-and-physical-stop) describes the provider futex teardown boundary and its limits.

The filesystem follows it and has no growable shared backing. Each guest process or thread talks to the VFS kernel worker through one fixed 69,632-byte lane: 4 KiB of control words and a 64 KiB payload area. File data stays in the kernel worker's own memory or in browser storage. The exception is a `/run` file that a guest maps with `MAP_SHARED`, which the kernel moves into a shared region of the file's current size.

## Explicit bounded declarations

An application that knows its capacity passes an issued declaration:

```ts
import { bytes, createRuntime, declareSharedMemoryPlatform } from "@waffle-os/runtime";

const sharedMemory = declareSharedMemoryPlatform({
  kind: "bounded",
  budgetBytes: bytes(3_221_225_472),
  counts: { fixedBuffer: true, sharedMemory: true, privateMemory: false },
});
const runtime = createRuntime({ sharedMemory });
```

The application asserts the capacity; Waffle does not measure it. The factory requires a positive safe-integer budget and three boolean counted kinds, and throws `TypeError` otherwise. It freezes its result. `declareSharedMemoryPlatform({ kind: "unbounded" })` declares the unbounded policy explicitly.

`createRuntime` accepts only an object issued by that factory. A literal, a spread copy, `null`, or a default-provenance platform read back from an earlier snapshot is refused with `TypeError` before any backing or Worker exists. Only an omitted or `undefined` option selects the default.

| Policy          | Default or explicit unbounded               | Explicit bounded                 |
| --------------- | ------------------------------------------- | -------------------------------- |
| Admission       | No limit, unless a native refusal set a cap | Declared budget                  |
| Default group   | Growable, 65,536 pages                      | Fixed, 16,384 pages              |
| Worker controls | Unbounded                                   | 64 MiB lifetime quota per Worker |

Snapshots report `source: "default"` for omission and `source: "application"` for a declaration. Neither is a measurement.

## What is charged

The ledger tracks pipe registries, group memories, Waffle control buffers and declared guest memory. It is a reservation budget, not a resident-memory measurement.

Each VFS lane is recorded at its fixed size before it exists. Like any fixed buffer, it adds to the charged total only when the declaration counts fixed buffers: under `counts.fixedBuffer: false` it is recorded with 0 charged bytes. Standalone low-level filesystem and process construction outside a page runtime has no ledger and remains an explicit trusted embedding boundary.

The interrupt loader and link-plan loader record memory declarations from the bytes they compile. For cooperative modules you compile yourself, call `declareModuleMemory(module, source)` before launch. This is trusted embedder data on the page, not something a guest can call. A bounded runtime refuses undeclared modules.

`SharedMemoryAdmissionError` extends `ProcessError`, with errno 48 and code `ENOMEM`; process startup reports `start-failed` with `ENOMEM`. A counted native `RangeError` refunds the failed construction, records a contradiction and lowers the effective page cap to at most the remaining charges. Backing a disposed runtime returned that the engine has not collected yet counts toward that cap, because it still occupies the engine; once collected, its bytes are available again below the cap. A failure for an uncounted kind returns `kind: "uncounted-platform"` without changing the cap, debt or history.

## Pools, physical stops and quotas

Admission tickets reserve construction headroom but never own a pooled backing. Bounded groups have fixed memory; reuse requires an exact shape and zeroes every guest-addressable byte first. Buffers exposed through `MemoryGroupHandle.buffer()` are never recycled.

Guest-memory charges return only after successful physical Worker termination and cleanup. Signals, logical exit and filesystem quiescence do not return them. Failed physical stops remain charged debt.

Each bounded Worker claims bytes from its own control quota before constructing a control or pipe buffer. A successful physical stop returns unused quota only. Consumed bytes stay as page-lifetime debt, because transferred endpoints can outlive their creator.

## External roots

Root adoption constructs the charged pipe registry and publishes it into `transport.data`. Await `adoptRuntimeRoot(transport, { memory })` before reading `workerProcessPipeRegistry(transport)` or posting a bootstrap request; `memory` lists the root's declared memories, or `[]`. Include `service.rootControlGrant(pid)` as `controlGrant` in the bootstrap request and forward `shared-control-allocation` messages to `service.rootControlAllocated(pid, buffer)`. If the embedder terminates a non-group root itself, call `service.rootStopped(pid)` after successful physical termination.

## Inspect the page

`runtime.sharedMemory.snapshot()` returns tracked holders, their declared sizes and states, available capacity, awaiting-collection bytes and debt. `effectiveBudgetBytes` is the admission cap after counted contradictions. The cap and contradiction history survive runtime disposal and later declarations, including the default. `check(plan)` is advisory and allocates nothing.

While a runtime runs, a process's filesystem lane returns once nothing can reach it any more: a Worker-hosted process's lane after the Worker physically stopped, the kernel confirmed it released the process and finished every request the process had running (a kernel that fails to answer keeps the charge until it is proven stopped), and the parent reaped it, since an exited child's transport and its lane stay reachable until then, the 24-byte process-owner lane and its per-image growable 128 KiB request body (8 KiB initial, charged at its 128 KiB maximum) after the guest stopped, the page dropped its join view, and the owner Worker acknowledged retirement or proved exit, the process owner's 68 KiB authority lane on the VFS kernel once the kernel acknowledged its fence or proved exit and the owner reported it dropped the lane or proved exit (it is control memory, so an owner whose exit is unproven keeps it charged past disposal, and once lanes are handed out or posted to an embedder `workers.fs` Worker it waits for its receipt), and a page-hosted command's or command root's lane after its filesystem work quiesced. A memory group member's lanes and owner lane stay charged, because the group's exit proof covers its backing, not the member alone. A `runtime.run` command root's process directory, exec transfer buffer and pipe registry return once the owner acknowledged root retirement or proved exit, every image of the root's tree physically stopped, and the command that ran it settled. The owner acknowledges root retirement after it retires every image of that root and finishes their accepted requests. Direct refund applies only while the runtime never handed out its process service. `runtime.processes()`, a `processHost`, an embedder `workers.preview1` or `workers.processOwner` Worker, a host adapter, and a guest adapter other than `installPrograms`' own Preview 1 launcher each hand it out, since its supervisor table, transports and launches reach every process directory; from then on every live and later command root keeps these charges until their receipts. The same hand-out keeps every filesystem lane charged then or later until its receipt, rolled-back lanes included, since the service's `transportFor`, `networkPathScope` and `launchWorker` and an injected host's own broker reach any process's lane. An embedder `workers.fs` Worker keeps the lanes it receives charged until their receipts. It is the kernel a process's lane attaches to, so it receives each spawned or exec'd process's lane in `attachSpawnedLane` and each lane the page connects in `attachLane`, and those lanes reach embedder code. The filesystem marks each such lane exposed as it posts it, and an exec successor's lane counts only once it is posted. A lane never posted to it stays the runtime's own and returns or is reused as it would be without the Worker: a `runtime.run` command root's lane, an exec successor's lane whose descriptor clone was refused, a lane whose post the host refused because disposal had begun or the kernel had failed, and the filesystem's own root lane. Command roots' process directories, exec transfer buffers and pipe registries stay refundable as well, because the Worker never receives them. Other backing a running runtime retires stays charged until a finalization receipt, which proves local reachability only. In browsers with Web Locks, the process-owner and filesystem kernel Workers register on their lifetime anchors before receiving shared backing. Returning from `terminate()` starts the stop. A grant of the exit lock only prompts a check of the anchors, and once a stop is requested the page also re-checks them every two seconds. The process owner keeps unacknowledged backing charged until the anchors prove exit. That proof can return a charge after runtime disposal. The filesystem waits for kernel exit proof before returning lanes or letting runtime disposal release the page guard. With an embedder `workers.fs` Worker the proof still gates disposal and the page guard, but returns no lane posted to that Worker: those lanes wait for their receipts. If no proof comes within three re-check intervals, `dispose()` rejects and the charges and the guard stay held, but disposal goes on: a late proof finishes it, and a later `dispose()` waits for it again. Neither the re-check nor a caller's bound keeps a host process such as Node alive. If the lock manager refuses the wait or the anchors are lost, the exit can never be proven, and disposal rejects for good with the charges and the guard held. A kernel that has not yet identified itself on its anchors has received no backing, so disposal cancels its startup and stops it without waiting. Bun uses its native Worker stop path. A failed startup follows the same rule: when it cannot stop a filesystem Worker it already started, `createRuntime()` throws an `AggregateError` holding both failures and keeps the charges and the page guard. So does a construction that fails after the filesystem started, such as an embedder `programs` option whose getter throws: `createRuntime()` stops the filesystem's Workers and rethrows, and returns the charges and frees the page once the kernel's exit is proven, at once under Bun, or, when a Worker cannot stop, throws that `AggregateError` and keeps the charges and the page guard. It still sends the live kernel its shutdown request, so the kernel releases its workspace locks, and once the kernel answers, or its shutdown deadline passes, the filesystem tries the stop again. A retry that stops the Workers returns the charges and frees the page once the exit is proven; one that throws keeps them. A terminate that throws, wherever the stop came from, leaves that Worker to be stopped again: disposal retries it and reports the failure. A failure after the Workers stopped, such as the final sync, is reported without holding the page. Disposal first asks the kernel to end every wait that only another owner, a change or the page could end: workspace lock waits, file lock waits, watch reads and an undecided takeover consent. From then on `filesystem.shutdownTimeoutMs` (default 10,000 ms) bounds how long the kernel may go without answering while any request waits on it: a request already in flight, a lane release, the drain, and the shutdown with its final sync. Each answer restarts it. Waits on guest code, such as an open filesystem section, a consumer stop or an `onDispose` hook, do not count. A kernel that cannot be sent that first request is treated as lost at once, and disposal rejects with that loss. A kernel still running at the deadline is treated as lost: every call waiting on it rejects with a `VfsOwnerLostError` saying unsynced writes may be lost, and its Workers are stopped. Once their exit is proven the page is freed and disposal rejects with that error. If they cannot be stopped, disposal rejects with an `AggregateError` holding the loss and the stop failure, and the page stays reserved. Otherwise disposal returns at once each charge whose backing is provably unmapped and unreachable:

- admission headroom and the filesystem's capacity promise, which have no backing;
- idle pooled groups, and retired groups, when every member that ever mapped the backing proved its exit and the application was never handed a buffer of it;
- filesystem lanes the runtime minted for itself, and request arenas, which went only to its own Workers, unless a group's member exit is unproven or the lanes were posted to an embedder `workers.fs` Worker.

Everything else keeps its charge until its own receipt. A launched member released without an exit proof, such as one parked in a closed futex wait or one on an engine with no Web Locks, may let the group reuse its pages, but its backing is never refunded at disposal; a reservation aborted before launch never mapped it. The exit proof is the owner taking the member's exit lock, and one residual is accepted: a member that launched but stopped before its Worker took the lock counts as proven unmapped once the owner takes it, although the terminated Worker may not yet have let go of the backing. A group whose member stop failed is debt, and while it remains no lane or arena is refunded either. Control buffers, pipe registries and owner-state buffers are never refunded at disposal either: the shared control allocator also serves embedder transports, such as an adopted root's process directory, and the root's pipe registry and control grant reach its embedder. A lane from `filesystem.createIdentity()`, a group that is still draining and, while a member exit is unproven, every lane and arena keep their charges too. Each buffer `MemoryGroupHandle.buffer()` returns gets its own receipt when it is handed out, so a growable group's buffer from before a growth keeps the backing charged after the newer buffer and the memory are collected. ECMAScript never promises that a finalization callback runs, so such a charge can stay for the page's life. Failed-stop debt never clears.

## Runtime network owner

The runtime's private Rust network executes as a nonshared ArrayBuffer factory. It constructs no WebAssembly.Memory or Instance and is never posted into a guest. This avoids WebKit's large fast-memory reservation for this small owner. It does not change guest descriptors, platform caps or memory-group accounting. The public `@waffle-os/runtime/network` native adapter still loads real Wasm. See [virtual network allocation](network-memory.md) for resource counts and conditional linear-length bounds; no physical memory or native workload claim follows.
