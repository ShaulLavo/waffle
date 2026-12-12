# Thread image Worker prewarm and kill latency

Status: Approved, scheduled after the threads launcher (#1390).

A `thread-spawn` builds a full image of the calling process in a new Worker. Creating a thread
takes about three times as long as the legacy test-only thread route took, and almost all of
that time is module loading in the new Worker. This plan measures the cost in browsers, then
keeps one Worker ready so a thread's image starts with its runtime already loaded. A second item
profiles how long a killed threaded process takes to report its exit.

## Where a thread create spends its time

Measured in Bun 1.4.4 on Linux x64, with each realm timestamping its steps. The figures are
medians over 19 sequential creates, at 29.3 ms per create:

| Step | Median |
| --- | ---: |
| `thread-spawn` → owner → page builds the image (reservation ticket, buffers, attachments, Worker constructed) and posts its start | 0.6 ms |
| Worker starts and its entry receives the request | 1.6 ms |
| the entry imports `browser/worker.js` | 14.3 ms |
| bootstrap until the process modules are requested | 2.3 ms |
| the process modules load (`loadProcessModules` in `browser/worker.ts`) | 5.6 ms |
| attachments, supervised waits, sockets and libc profile | 2.0 ms |
| other bootstrap before instantiation | 1.4 ms |
| instantiate (the process's compiled `WebAssembly.Module` is reused) | 1.2 ms |
| start report → page → owner → the caller returns and the thread enters | 0.2 ms |

About 20 ms is module loading. `ReadyWorkerPool.take` (`browser/process-broker/worker-pool.ts`)
creates a new Worker on every call. `browser/preview1-worker.ts` imports `worker.js` only once its
request arrives, and the process modules load after that. Starting the process-module import
alongside `worker.js` made no difference in Bun: both load on the Worker's one thread. Bun also
loads each Worker's modules from TypeScript sources, where a browser loads one prebuilt bundle,
so the browser figures may differ.

## Prior art

- Emscripten's pthread pool (`PTHREAD_POOL_SIZE`, and `PTHREAD_POOL_SIZE_STRICT`) creates Workers
  before the program needs them and loads the runtime and the compiled module into each. A
  `pthread_create` then takes a loaded Worker instead of starting one. We borrow the loaded spare
  but keep a single one, filled lazily, because each idle Worker costs memory and counts against
  the browser's Worker limits.
- Pools of ready Workers in Node and in browser task runners (`workerpool`, `piscina`) trade an
  idle Worker for start latency in the same way.

## Design

1. **Measure first.** Add the per-step timestamps to the thread runtime browser runner and record
   the create breakdown in Chromium, Firefox and WebKit. Build the steps below only if the module
   loading share is large in browsers too.
2. **A preload message.** `browser/preview1-worker.ts` accepts a preload message that carries no
   request and no capabilities. It imports `worker.js` and, when asked, the process modules, then
   waits for its request as today. A preloaded Worker bootstraps exactly like a new one.
3. **One spare per entry.** `ReadyWorkerPool` keeps at most one preloaded spare per Worker entry.
   The first `THREAD_LAUNCH` of a threaded process fills it, so single-threaded programs never pay
   for it. `take` returns the spare when there is one and starts the next spare in the
   background. The spare is dropped when the last threaded process exits and when the runtime is
   disposed.
4. **Measure again.** Re-run the paired create benchmark and the browser breakdown, with p50, p95
   and CPU time.

The first thread of a process still pays the full start. Every later thread should save the
Worker start and the module loading: about 16 to 22 ms of the 29 ms in Bun.

## Costs

- One idle Worker, with the image runtime loaded, while a threaded process runs.
- That Worker counts against the browser's limit on concurrent Workers, which is lowest in Safari
  on iOS. The spare is the first Worker to drop when a launch would exceed the limit.
- Preloading moves module loading earlier, so its CPU time is spent even when no second thread
  is spawned.

## Authority

A spare Worker holds no capability. It receives no memory, lanes, ports or descriptors until its
request arrives, just as a constructed Worker holds none today between `construct` and the start
post. The preload message names no process, so one spare serves any threaded process of the
runtime.

## Alternative

A slimmer import graph for thread images: split `browser/worker.ts` so that a thread image loads
only what a thread needs. It saves less, because a thread image needs most of the image runtime
(the descriptor table, the filesystem client, the process client and the signal dispatcher). It
also changes the main image's bootstrap, and it leaves the Worker start in place.

## Kill latency

Kill-to-exit of a threaded process with 3 busy siblings, 9 paired rounds:

| Main thread | Legacy route p50 / p95 | Thread images p50 / p95 |
| --- | ---: | ---: |
| parked in a wait | 8.2 / 9.6 ms | 20.4 / 25.2 ms |
| spinning | 8.9 / 11.4 ms | 21.8 / 25.4 ms |

The two routes are timed to different endpoints. Thread images are timed from
`runtime.spawn(...).signal(9)` to its `result`, which includes stopping every image of the
process. The legacy route is timed from its test host's `kill` to its supervisor's exit report.
Profile the thread-image path from the signal to the exit report and on to `result`: the owner's
kill, each image's stop and exit proof, and the backing's images fence. Fix any local hot spot,
and re-measure with both routes' endpoints stated.

## Threat model and non-goals

- The spare must never run guest code or hold a capability before its request. A test checks
  that a preloaded Worker that never gets a request is stopped at dispose with nothing charged.
- This plan does not change what a thread image contains, how it is admitted or how it stops.
- No pool larger than one spare and no spare for main images. A larger pool needs measured
  demand.

## Verification

- The browser runner's create breakdown in all three engines, before and after.
- A paired create benchmark against the previous launcher, with p50, p95 and CPU time.
- The thread runtime browser runners pass in all three engines with the spare in use.
- Tests for the spare: it is filled on the first thread launch, refilled after `take`, and
  dropped at the last threaded exit and at dispose.
