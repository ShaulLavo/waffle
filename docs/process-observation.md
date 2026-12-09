# Process execution observation

The process observation contract in `@waffle-os/runtime/adapter/host` separates an execution's observation lifetime from ordinary
process authority and consuming waits. This host contract requires
`waffleHostInterface` 2. It adds no guest import.

## Results and canonical sources

`captureProcessObserver(transfer).read()` returns one of these results:

```ts
type ProcessObservation =
  | { readonly kind: "pending" }
  | { readonly kind: "selected"; readonly result: ProcessExit }
  | { readonly kind: "terminated" };
```

A selected result comes from the original canonical outcome word. Directory-backed
processes keep that word in their process row. Standalone roots and direct
supervisor executions keep their existing non-recycled word, including its
external aliases. There is no copied terminal result or second selector.

An observer retains the admitted source, full PID, immutable owner domain, and
one 16-byte shared token. A directory transfer also captures its slot. A standalone
transfer carries the original `OutcomeTransfer`. Lazy supervisor activation reuses
the same association and token. It does not allocate another observation.

Before native return, the observer can read the exact selected result after
consuming collection. After native return, it returns `terminated` without reading
a recycled process row. That result has no exit code or signal. An ordinary exit
of 137 remains an ordinary exit, not evidence of SIGKILL.

The observer is read-only. Ordinary `OutcomeCell`, signal, descriptor, job, and
process operations still require live authority. They cannot use an observer to
act on a collected process or its successor. Existing standalone `readOutcome`
aliases retain their ordinary semantics after observation expiry.

## Native ownership

The owner captures its exact consumer and closes admission before stopping it.
A successful void native return ends that consumer's product lifetime
synchronously. A promise ends it only on fulfillment. Invocation, rejection,
a guest completion message, and removal from a host map do not end it.

An aggregate process joins every accepted initial or late consumer, including
rollback workers and its control-reading service. An arbitrary launcher rejection
cannot prove that no native consumer was constructed. Its uncertain ownership
remains retained and strong cleanup reports failure. A runtime-owned no-agent
rollback can close only after its accepted preparation and exports are reconciled.

An external root captures its admitted transfer before asynchronous entry:

```ts
const pid = processes.reserveRoot({ outcome }, controller);
const observation = processes.rootObservation(pid);
const stop = processes.captureRootStop(pid, () => worker.terminate());
```

The bootstrap request carries `observation` alongside the original outcome.
`stop` is idempotent and remains valid after logical root retirement. On Node, a root's memory group takes the promise `stop` returns as the report that the root's thread ended, so return the Worker's `terminate()` promise or one that settles after it. It invokes
its captured native consumer, not a fresh PID lookup. The owner must capture an
accepted asynchronous acquisition before it can race shutdown. A controller's
captured `stop` hook remains part of that inventory. After directly terminating that
root consumer successfully, the external owner calls `rootStopped(pid)`. This retires
only the captured controller consumer and releases its stop closure. Other accepted
consumers still need their own returns. If the captured hook is already invoking or
has returned a promise, its result remains authoritative. Reentrant acknowledgement
cannot settle a pending or failed stop. A metadata-only root with no accepted native
consumer does not invent a native-return event.

Native return is a product boundary. It does not prove that every physical reader
has closed, reclaim operating-system memory, or discharge memory-group, GPU,
pipe, shared-control, or filesystem obligations.

## Foreign adapter launch failures

The browser adapter entry has type
`(context: ProcessContext) => ProcessHandle | Promise<ProcessHandle>`.
`ProcessHandle.terminate(): void | Promise<void>` owns physical cleanup of every
consumer accepted by that entry, including partially completed setup. A returned
handle is still required when the adapter selects `context.startFailed(error)`.
Selecting that result reports startup failure; it does not certify cleanup.

Exec also joins that exact accepted handle before retiring the old image's member or
memory ticket. Returning a wrapper around `launchWorker` does not transfer its extra cleanup
to the Worker's `cleanup` option. During replacement, the borrowed Worker handle stops only
that image's native resources. It does not close process observation or release membership.
The image owner joins the adapter wrapper, checks the native stop and then releases the
old member. A wrapper can therefore clean up before or after calling its Worker handle
without recursively joining its own replacement. Late handles remain owned, and cleanup
rejection retains debt. Concurrent Runtime disposal joins the same accepted stop once.

An adapter with local asynchronous work can return its handle immediately and catch
the work's startup error with `context.startFailed(error)`. After successful entry,
use `context.fail(error)` for execution errors. Register revocation synchronously
before starting work, close further admission on revocation, and retain all accepted
acquisitions. The handle's `terminate` must join the caught work's completion fence
and release those resources. Joining the original rejecting body promise again
would report the execution error as cleanup failure and prevent native return.
Failures of the completion fence or resource cleanup must still reject. A caught
error alone is no proof that work or resources are quiet.

For an adapter that must throw or reject before returning a handle, the existing
`ProcessController` can own entry through its `launch(context)` method. Register
that one controller before entry with `registerController(pid, controller)`. Its
captured `stop(): void | Promise<void>` must account for every partial acquisition
by `launch`. `revoke` closes admission, and `quiesce` fences admitted adapter work.
Waffle joins that fence with the controller's filesystem fence before invoking
`stop`. A fulfilled stop certifies native return even though launch failed;
a rejected adapter fence, filesystem fence or stop retains uncertain ownership.
An auxiliary controller without `launch` cannot certify resources acquired by the
separate generic adapter entry. Do not register a second controller for a PID.

A raw foreign throw or rejection without either owned cleanup path remains a
startup failure with uncertain native ownership, even if the callback appears to
have allocated nothing. Disposal rejects and observation stays `selected`.
Waffle's own confirmed no-agent rollback is a separate case. Do not wrap an
unknown foreign launcher in a dummy successful handle or suppress a cleanup error
to turn its selected result into `terminated`.

Startup diagnostics retain the [host ABI policy](host-abi.md#spawn-error-details).
An admitted `runtime_proc` child leaves stderr rendering to its parent; an
embedder-controlled launch gets one inherited-stderr fallback unless its controller
owns the diagnostic. Cleanup failure does not select another outcome or render
that startup line again. The focused cases in
`tests/browser-process-broker.test.ts` cover raw synchronous and asynchronous
failure, caught startup/body failure with a returned handle, auxiliary-controller
non-ownership, and controller-owned launch failure with independent cleanup fences.

## Collection and capacity

A consuming wait still returns the exact result after the existing filesystem and
terminal fences. It does not wait for native termination. Logical collection
immediately forwards ancestry through helpable phase 3. Phase 4 means forwarding
is complete but native-return eligibility may still be pending. It grants no
ordinary process authority and is not an ancestry dependency.

A process row is reusable only after both logical collection and native return.
The token expires before the tagged row flag is published. Both orders work
without delaying collection. Whole-job collection releases its job header and
forwards internal edges without waiting for every member's native promise.

Pending or failed native returns occupy existing process capacity. At full
capacity, another spawn can return `EAGAIN` until a slot becomes reusable.
Successful repeated stops impose no cumulative launch-count quota.

The directory has exactly `32 + P * 89 * 8` bytes. This is 729,120 bytes at
`P = 1,024` and 46,661,664 bytes at `P = 65,536`. Each admitted execution also
allocates its token through the ordinary shared-control allocator. Existing byte
grants charge all sixteen bytes. Logical collection and token expiry refund no
consumed grant bytes. Allocation failure remains `ENOMEM`.

## Bootstrap cleanup

Generic and threaded bootstrap capture one observer before initial authority
acquisition and asynchronous imports. Runtime-owned acquisition failures reread
that same observer. Pending or invalid observation preserves the original error
object. Only an authenticated selected result or the distinct runtime-owned
terminated unwind changes the completion path.

A terminated unwind still releases already owned resources. It cannot claim a new
outcome, infer signal 9, call an executor completion hook, or publish a replacement
exit. Actual local cleanup failures remain failures.

## Operation diagnostics

Set `observeOperations: true` in `createRuntime()` and call
`runtime.operationDiagnostics()` from the owning page. Reading a snapshot does
not start the process service. The accessor reports `disabled` by default,
`empty` before a capture exists, or `unavailable` if optional setup fails.

The built-in Preview 1 launcher captures commands with one declared private
Wasm memory. Each row has a PID, image generation, and runtime-local capture ID.
A recording holds up to 16 owned rows and the last 16 departed rows. The runtime
charges a single fixed 2,560-byte shared buffer. `skippedImages` counts eligible
images that arrive while the table is full. A row can omit a summary if its
Worker is updating it during a read.

| Summary        | Active phases                                                                                                                                                             | Confirmed result                                                                                                                                                                                       |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `pipeReadWait` | `waiting` starts at the first wait attempt after an unready scan. This covers an indefinite post-entry poll with one read subscription on a pipe.                         | A readiness event, including hangup, completes the operation. A pending signal or an unwind from the process wait guard cancels it. Readiness alone gives no byte count.                               |
| `fsResolve`    | `submitted` means the client posted a cold resolve. `accepted` means the service queued that same request. The service can already have replied when the page samples it. | A decoded path result completes the operation, including a path with an absent final component. A numeric errno or transport error fails it. The completion's explicit cancellation branch cancels it. |

Elapsed times cover the guest's observed interval in milliseconds. Pipe time
runs from the first wait attempt through poll settlement, including any
rescans. Filesystem time runs from successful submission through completion,
including reply decoding. A submission failure has no elapsed time. The
acceptance mark provides no separate backend duration. Measured times saturate
at 4,294,967,295 milliseconds. An active operation that starts after its clock
offset saturates has no readable elapsed time.

Counters saturate and count confirmed results. Sampling does not change them.
If the broker releases an image with an observed active operation and no
confirmed result, the departed row records `retired-unconfirmed` and keeps
the last confirmed result and counts. Its elapsed time comes from the last
readable sample and can include time after a native stop. Snapshots are scalar copies. They can
miss fast transitions or old images as history rotates. Startup, admission,
worker memory, and thread observations have their own scopes.

## Start states

`(await runtime.processes()).startStates()` lists every live process launch with the
last start step it reached. When a start hangs, the step names where it stopped. Each
call returns fresh, authority-free snapshots:

```ts
type ProcessStartState = {
  readonly pid: number;
  readonly parentPid: number;
  readonly job: number;
  readonly generation: number;
  readonly executable: string;
  readonly step: ProcessStartStep;
  readonly at: Partial<Record<ProcessStartStep, number>>; // performance.now() ms
};
```

The steps, in order:

| Step                  | Reached when                                                                                                |
| --------------------- | ----------------------------------------------------------------------------------------------------------- |
| `launching`           | The broker invoked the adapter. An embedder launcher that awaits before `launchWorker` stays here.          |
| `worker-constructed`  | `launchWorker` constructed the Worker.                                                                      |
| `start-posted`        | The start request and its ports were posted to the Worker.                                                  |
| `worker-started`      | The page received the Worker's first message. Bootstrap posts one on entry.                                 |
| `runtime-loaded`      | Bootstrap loaded the process client modules.                                                                |
| `group-joined`        | Bootstrap attached the memory group member and took its lifetime locks, or had no group.                         |
| `modules-loaded`      | Bootstrap loaded the process host modules.                                                                  |
| `installing-bindings` | The worker is entering installation of inherited descriptors.                                               |
| `bindings-installed`  | The worker finished installing inherited descriptors.                                                       |
| `instantiating`       | Imports are ready. The worker is entering the native Wasm constructor or the executor's instantiation hook. |
| `memory-bound`        | The guest's linear memory is bound.                                                                         |
| `instantiated`        | The guest module is instantiated, before entry.                                                             |
| `running`             | Executable entry committed.                                                                                 |

A start stuck at `start-posted` has no observed bootstrap progress. The Worker may
still be loading its script or waiting for the start message. A worker script that
fails to load fires the Worker's `error` event and fails the start.

The record costs one small object per launch and adds no message. The page stamps the
steps it passes itself. The bootstrap steps share the Worker's memory sample cell
until memory is bound, so the page sees only the latest when it looks, stamped with the
Worker's own clock; that time can precede the page's receipt of the first message.
Imported memory can bind before the constructor or hook runs. When the cell already
holds bytes, it skips the `instantiating` marker.
`memory-bound` and `running` are read from shared state and stamped when the page first
sees them, at a later Worker message or a `startStates()` call. A snapshot can reach
`running` before the page processes the Worker's first or instantiation message.
Those intermediate timestamps can be absent. Launches without a
worker (host programs, commands and controller launches) stay at `launching` until their
adapter returns. A process leaves the list when its worker reports its end or the broker
stops it.

For ordinary process and wait signatures, see [Host ABI](host-abi.md).
For the captured-intrinsic boundary, see [Private process authority](private-authority.md).
