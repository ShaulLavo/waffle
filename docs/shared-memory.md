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

`SharedMemoryAdmissionError` extends `ProcessError`, with errno 48 and code `ENOMEM`; process startup reports `start-failed` with `ENOMEM`. A counted native `RangeError` refunds the failed construction, records a contradiction and lowers the effective page cap to at most the remaining charges. When backing that is awaiting collection could explain the refusal, the request is refused but no contradiction is recorded and the cap stays: the same request can succeed once the engine reclaims that backing. A failure for an uncounted kind returns `kind: "uncounted-platform"` without changing the cap, debt or history.

## Pools, physical stops and quotas

Admission tickets reserve construction headroom but never own a pooled backing. Bounded groups have fixed memory; reuse requires an exact shape and zeroes every guest-addressable byte first. Buffers exposed through `MemoryGroupHandle.buffer()` are never recycled.

Guest-memory charges return only after successful physical Worker termination and cleanup. Signals, logical exit and filesystem quiescence do not return them. Failed physical stops remain charged debt.

Each bounded Worker claims bytes from its own control quota before constructing a control or pipe buffer. A successful physical stop returns unused quota only. Consumed bytes stay as page-lifetime debt, because transferred endpoints can outlive their creator.

## External roots

Root adoption constructs the charged pipe registry and publishes it into `transport.data`. Await `adoptRuntimeRoot(transport, { memory })` before reading `workerProcessPipeRegistry(transport)` or posting a bootstrap request; `memory` lists the root's declared memories, or `[]`. Include `service.rootControlGrant(pid)` as `controlGrant` in the bootstrap request and forward `shared-control-allocation` messages to `service.rootControlAllocated(pid, buffer)`. If the embedder terminates a non-group root itself, call `service.rootStopped(pid)` after successful physical termination.

## Inspect the page

`runtime.sharedMemory.snapshot()` returns tracked holders, their declared sizes and states, available capacity, awaiting-collection bytes and debt. `effectiveBudgetBytes` is the admission cap after counted contradictions. The cap and contradiction history survive runtime disposal and later declarations, including the default. `check(plan)` is advisory and allocates nothing.

While a runtime runs, backing it retires stays charged until a finalization receipt, which proves local reachability only. Disposal runs only after every Worker the runtime started has stopped, including the filesystem's own Workers. If those did not stop, disposal keeps every charge and the page guard, and rejects. A failure after they stopped, such as the final sync, is reported without holding the page. Otherwise it returns at once each charge whose backing is provably unmapped and unreachable:

- admission headroom and the filesystem's capacity promise, which have no backing;
- idle pooled groups, and retired groups the application was never handed, because every member exit is proven before a group retires;
- lanes, arenas, control and pipe buffers that went only to the runtime's own Workers, unless a group still waits for a member's exit proof.

Everything else keeps its charge until its own receipt. That covers a lane from `filesystem.createIdentity()`, an adopted root's pipe registry and control grant, group memory from `MemoryGroupHandle.buffer()`, a group that is still draining and, while one drains, every buffer the runtime posted to its Workers. ECMAScript never promises that a finalization callback runs, so such a charge can stay for the page's life. Failed-stop debt never clears.

## Runtime network owner

The runtime's private Rust network executes as a nonshared ArrayBuffer factory. It constructs no WebAssembly.Memory or Instance and is never posted into a guest. This avoids WebKit's large fast-memory reservation for this small owner. It does not change guest descriptors, platform caps or memory-group accounting. The public `@waffle-os/runtime/network` native adapter still loads real Wasm. See [virtual network allocation](network-memory.md) for resource counts and conditional linear-length bounds; no physical memory or native workload claim follows.
