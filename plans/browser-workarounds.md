# Browser workaround evidence

Each entry identifies an active workaround, the environments that needed it, and the evidence
required to remove it. Versions identify recorded runs. Unmeasured environments have unknown
scope. Linux Playwright WebKit, shipped macOS Safari, iOS Simulator Safari, and physical iPhone
results are separate. [Tracking issue](https://github.com/waffle-computer/kernel/issues/303).

**Reproduced** means a recorded run observed the behavior. A browser defect requires an isolated
control. **Suspected** marks a proposed explanation awaiting proof. **Reported** means an upstream
report exists. **Fixed** names the layer where the correction landed. **Retired** means Waffle
removed the workaround after its removal check. An active workaround can fix a Waffle symptom
while the underlying behavior persists.

## Guest watch loses a wake after a quiet write

- **Site.** The notification relay uses reusable blocking wait Workers for guest watch forwarding.
  [Relay](../packages/waffle/browser/notification-worker.ts) and
  [blocking wait](../packages/waffle/browser/notification-blocking-wait.ts).
- **Evidence.** Reproduced on Linux with Playwright 1.64.1, WebKit 2370 (27.2). Native
  `Atomics.notify` returned 1, but the relay's `Atomics.waitAsync` promise stayed pending. An
  isolated native Worker resumed after an unrelated message, without a second notify. The pinned
  WebKit source locates the gap between checking timers and registering the timer wake callback.
  Waffle fixed the relay in PR 375. The old relay stalled at handoff 13,889. The fixed relay passed
  200,000 handoffs and 200 fresh guest-watch contexts. The unchanged watch also passed on
  Chromium 156 and Firefox 157. The Linux distribution and exact versions for those two controls
  are unknown. Scope on macOS Safari, iOS Simulator Safari, and physical iPhone is unknown.
  [Reproduction and engine revision](browser-runtime.md#serial-guest-watch-notification-stall),
  [relay fix](https://github.com/waffle-computer/kernel/pull/375), and
  [handoff runner](../packages/waffle/tests/notification-race-browser-runner.ts).
- **Cost.** Up to three reusable blocking wait Workers per guest, started only once the guest
  parks in a notification wait and waiting only while it stays parked. A guest that never
  blocks there (the Browser engine's event loop) starts none. The relay remains event-driven.
- **Removal check.** Before switching back to native async waits, repeat the isolated handoffs
  and real quiet and socket-ordered watch writes with the workaround disabled on supported
  affected engines. Require each successful notify to settle without an unrelated message and
  the guest to receive the notice. Retain the blocking-worker path as a positive control.

## Timed async waits lose their wake

- **Site.** `atomicsWaitAsyncFor` in
  [host intrinsics](../packages/waffle/proc/intrinsics/host.ts) keeps each finite-timeout async
  wait a fresh native timed wait and adds a `setTimeout` just after its deadline. The timer wakes
  the Worker, yields one task so a native result already due wins, and otherwise reads the cell:
  changed settles `"ok"`, unchanged `"timed-out"`. WebKit also delivers native wakes late (230 of
  698 count-1 notifies arrived after a 2 ms grace in review), so the result is a hint; every
  caller rechecks its own state, and every served cell is incremented or cleared before its
  notify. "ok" never reports a notify from before the call, a zero timeout is a synchronous poll,
  and the native waiter leaves at its own deadline, so none lingers to take a later count-1
  notify. Deadlines past the host timer limit get no backstop, like untimed waits. Used by the
  thread service's pipe and offset waits, the filesystem request-memory retirement and
  quiescence waits (50 ms recheck), the VFS guest client's reply wait (50 ms) and the VFS kernel
  doorbell (250 ms) in `vfs/transport/`. An earlier version shared one untimed native wait per view; review found it left
  waiters that took count-1 notifies, reported notifies from before a retry, and turned zero
  timeouts async.
- **Evidence.** Reproduced on Linux with Playwright 1.64.1, WebKit 2370 (27.2). This is the same
  lost resolution wake as the guest watch entry above, much more frequent for timed waits. A
  Worker looping `Atomics.waitAsync(word, 0, seen, 10)` against a Worker that notifies every 0 to
  3 ms stops after 6 to 8 waits; untimed, 2 of 12 pages stopped within 30 s. After one lost wake,
  other async waits in that Worker stop too, until a message or timer wakes it. In Waffle this made
  the WebKit `threads-runtime` suite time out on "sibling descriptor reuse" in about 2 to 5 percent
  of loaded runs (4 of 240 on main, 5 of 240 before PR 598), because the thread service's stdin
  wait never settled; 0 of 240 with the helper. Chromium 156 and Firefox 157 never stalled. Raw
  untimed waits that follow timed waits in the same Worker stalled in 2 of 3 WebKit runs of the
  browser check, which is why the teardown loops recheck and the open loops below matter.
  Scope on macOS Safari, iOS Simulator Safari, and physical iPhone is unknown.
  [Browser check](../packages/waffle/tests/wait-async-browser-runner.ts).
- **Cost.** One host timer per pending timed wait. Teardown waits recheck every 50 ms. Each idle
  VFS lane costs the kernel Worker one doorbell recheck pass every 250 ms.
- **Removal check.** Run the browser check with the helper replaced by native timed waits on each
  supported engine; remove the helper when the native run never stalls.
- **Open.** These `waitAsync` loops have no backstop and can still hang on WebKit when a wake is
  lost: the network ring's 100 ms write wait (`browser/net/ring.ts`) and its reader wait
  (`browser/net/host.ts`, through `RingReader.waitAsync` in `browser/net/ring.ts`),
  `waitForVfsQuiescence` (`vfs/runtime-bridge.ts`), the pipe relay (`waitChanged` in
  `proc/pipes.ts`), and the process broker and terminal input loops in `browser/`. The VFS guest
  client's untimed reply wait stalled the WebKit `threads-runtime` fd cases in about half of runs
  (the thread service's 10 ms stdin wait lost a wake first) until it and the kernel doorbell moved
  to the helper. Each loop rechecks its state, so a bounded
  `atomicsWaitAsyncFor` recheck would cover it. The network ring and quiescence tests replace the
  global `Atomics.waitAsync` to count or race waits, so they need a seam on the captured intrinsic
  first. Measure the idle timer cost before converting the long-lived loops.
  Two more were converted and then taken back out of PR 603 after review. The GPU command ring
  (`RecordRing.waitAsync` in `browser/gpu/ring.ts`): the backstop's cell read can run after the
  grant is sealed or the service reader fence has joined, so it needs fresh admission or a
  backstop that requests a recheck without reading the ring. The terminal session's
  `waitForChange` (`browser/terminal-session.ts`): continuing the native promise through the
  captured `then` consults guest-modifiable Promise species there, so a throwing species getter
  could reject the wait before the cursor rechecks geometry or revocation; it needs a
  continuation that never reads `constructor` or species.

## Worker termination and shared-page reuse

- **Site.** For applicable process Workers, the broker selects SIGKILL and waits for a running
  guest's unwind report before native termination. An individual stop with live siblings closes
  its exact wait record without adding a wake. After native termination has been attempted for
  every admitted agent and pending admissions have resolved, the owner irreversibly seals the
  group, closes current and retired wait records, and notifies their pending addresses. This
  wake can occur before cleanup completes. [Broker](../packages/waffle/browser/process-broker.ts),
  [group owner](../packages/waffle/group/state.ts), and
  [group lifetime contract](../docs/memory-groups.md#lifetime-and-physical-stop).
- **Evidence.** Reproduced on the Linux PC with Playwright WebKit 27.2, Chromium 156.0.8078.4,
  and Firefox 157.0. Reuse immediately after `Worker.terminate()` let a busy Wasm guest write
  into a sibling's pages on all three engines. The Linux release and Playwright package version
  are unknown for this record. C4D2 iPhone Simulator Safari 26.5 on iOS 26.5
  (WebContent 8624.2.5.10.4) reproduced the busy writes in 24 of 24 no-gate controls.
  Its terminated untimed sleepers held their Web Lock past the 30-second cap in 3 of 3 runs.
  The matched Linux WebKit sleepers released it in 3 of 3 runs. A Bun 1.4.4 Linux control stopped
  the parked Worker promptly and the next one-count notify reached the live sibling.
  Shipped macOS Safari and physical iPhone scope is unknown for these probes.
  [Parked waiter evidence](group-futex-retirement.md#problem),
  [busy-member evidence](group-futex-retirement.md#gap-1-a-member-running-guest-code-when-terminated),
  [reuse runner](../packages/waffle/tests/running-member-reuse-browser-runner.ts), and
  [broker stop runner](../packages/waffle/tests/stop-order-browser-runner.ts).
- **Separate crash observation.** Terminating a polling guest could crash a Linux WebKit page.
  The broker now allows a guest that polls to unwind first. The iOS 26.5 simulator had no page
  crash in 60 direct polling stops or 120 broker stops. The remaining direct Linux WebKit crash
  after the exit report is an engine bug, a shared-memory grow during the worker's teardown
  ([cause](group-futex-retirement.md#gap-1-a-member-running-guest-code-when-terminated)); the
  product has no workaround for it. The serial CI page losses have their own evidence.
  [Stop-order controls](group-futex-retirement.md#gap-1-a-member-running-guest-code-when-terminated)
  and [CI triage](ci-flakes.md#webkit-drops-in-the-browser-serial-job-2026-11-11-to-2026-11-21).
- **Cost.** A non-polling guest can consume the one-second unwind cap. Busy exits remained
  unproved through the 60-second observation cap on Linux WebKit and the iOS simulator,
  withholding pages. On the simulator the guest kept a core busy until the tab closed.
  Group teardown can wake a raw waiter, which must recheck its condition.
- **Removal check.** Test each affected browser with and without the stop-order mitigation.
  Require the page to survive the polling stop. Before removing the teardown-only wake,
  prove actual exit without it, no writes after page reuse, and a live sibling receiving
  its intended notify. Preserve native wake counts and the safety proofs in every case.
  Pages may be reused only after physical stop and cleanup of the exact incarnation and
  either its closed parked-wait record or proof that its thread exited. A failed cleanup
  retains the member's debt.

## Terminated Worker stays alive after a received port's peer closes

- **Site.** Before the broker releases the peer of any port a guest's bootstrap carried (its
  filesystem lane, notification relay registration, network and graphics), it terminates a
  guest Worker that has not claimed its bootstrap, so that Worker never handles it. Each image
  has one shared [claim word](../packages/waffle/core/control/bootstrap-claim.ts). One
  [builder](../packages/waffle/browser/process-broker/bootstrap-claims.ts) produces every
  runtime-owned capability record in the bootstrap and puts the word on each: the process
  transport, the filesystem connection and the identity nested in the transport, the pipe
  registry handle, inherited pipe and pty tokens, and the serialized outcome. User spawn metadata passes through unchanged. Every decoder of those
  (process state, the pipe registry, pipe and pty endpoints, inherited bindings, the
  filesystem client and its sections, and the outcome) compare-and-swaps it to claimed before
  it yields any authority, so `bootstrap()` and custom workers claim alike, and the broker swaps it to retired just
  before that early `terminate()`. Exactly one wins. A claimed Worker already holds its ports
  and keeps its fenced stop, so a guest that runs before its first report reaches the page is
  never terminated inside a section. A retired Worker can claim nothing, so terminating it
  abandons nothing. Its filesystem identity is reaped rather than joined, and a later revoke
  no longer downgrades that reap. Suspension, signal delivery, child exit and the stop fence
  all go through this one check, and the stop path awaits that same `terminate()` and keeps
  its failure accounting. [Worker image](../packages/waffle/browser/process-broker/worker-image.ts)
  and [broker images](../packages/waffle/browser/process-broker/process-images.ts).
- **Why not terminate first always.** A guest Worker enters terminal sections and holds the
  terminal gate inside them. The image fence joins those sections, and nothing releases a
  gate held by a terminated pid, so terminating a running guest could hang the fence or wedge
  the terminal. Filesystem sections recover through reaping; terminal and pipe sections do not.
- **Evidence.** Reproduced on Linux with Playwright 1.64.1 and Firefox 157.0. If a Worker handles
  a message carrying a transferred `MessagePort` after the port's peer closed, `terminate()`
  never completes: the Worker stays in Canceling with an unreleased `MessagePort` WorkerRef and
  keeps running idle GC. A standalone control leaked 20 of 20 Workers; terminating before the
  peer closes, or closing after the Worker reported, leaked none. Through the real broker, a
  signal sent right after start ended the process before its Worker handled the bootstrap, and
  revocation closed the peers first. At `3e3c177f` that left 1 to 11 of 60 to 80 terminated
  guests alive per case; with this rule, none in Chromium, Firefox or WebKit.
  [Fast-exit runner](../packages/waffle/tests/fast-exit-browser-runner.ts).
- **Cost.** None for a guest that starts. A process that ends before its Worker reported stops
  without running its guest, as it would after handling the claimed outcome.
- **Sibling startup.** A posted sibling can still be loading its script when the process stops.
  Firefox 159 reproduced a failed stop when the second script response took 1.35 seconds.
  The one-second guest unwind timer had already expired, so the page ended the Worker before
  it could report its lifetime. Filesystem quiescence and the [thread stop](../packages/waffle/browser/process-broker/threads/launch.ts)
  now share one wait of up to ten seconds for that report. A refused start keeps the owner
  port open until retirement. If the report never arrives, the broker still retires an
  unclaimed bootstrap and keeps the memory charged without proof of exit.
- **Open gap.** We have not reproduced a started Worker still connecting its port through
  a busy page. A message round trip on the port would establish that it had connected before
  the peer closed.
- **Removal check.** Run the fast-exit runner on each engine with `retireUnstarted` disabled.
  Remove it once no engine leaks a terminated guest Worker in repeated loaded runs.

## Shared memory on a port its sender closes at once

- **Site.** The kernel asks the page for shared state (a pipe's shared handle, a synthetic file's
  offset cell) with a numbered request, and the page answers with an `ANSWER_PAGE_REQUEST` on the
  channel it sends every kernel request on, which stays open. No one-shot reply port carries
  shared memory. [Page requests](../packages/waffle/vfs/worker/page-request.ts) and
  [host client](../packages/waffle/vfs/worker/host-client.ts).
- **Evidence.** Reproduced on Linux with Playwright 1.65.2 and Firefox 159.0. A message holding a
  `SharedArrayBuffer`, plain or growable, raises `messageerror` at the receiver when the sender
  calls `close()` on its port in the same task as `postMessage()`, whichever side created the
  channel: 20 of 20 cases. The same message arrives when the port is closed 50 ms later or never,
  and a message without shared memory arrives even with the immediate close. Chromium and WebKit
  deliver every case. When the page answered on a reply port and closed it (`15e3a3446`), a lane
  reading a synthetic file another lane opened never returned in Firefox and passed in Chromium;
  without the close, or with the numbered answer, it passes in Chromium, Firefox and WebKit.
  Scope on macOS Safari, iOS Simulator Safari and physical iPhone is unknown.
  [Kernel relay runner](../packages/waffle/tests/kernel-relay-browser-runner.ts).
- **Cost.** None: each answer is one request on an existing channel instead of a new port.
- **Removal check.** Before shared memory travels on a port its sender closes right after posting,
  run the isolated close-after-post control in Firefox and require the message to arrive, then
  run the kernel relay runner on every engine.

## Filesystem backing on demand

- **Site.** The fixed filesystem root includes segment zero at construction. The other
  95 segments get fixed 16 MiB backing individually on first use. PR 461 replaced the
  95 eager empty growable segments. The ledger still charges the advertised extra capacity
  as one promise, with no backing for unused extra segments.
  [Allocator](../packages/waffle/fs/shared.ts),
  [segment constructor](../packages/waffle/fs/protocol.ts), and
  [reservation contract](../docs/shared-memory.md#size-for-safari).
- **Evidence.** The examined Safari WebKit 7624.2.5 branch reserves address space for the
  declared maximum of a growable shared buffer. Exact correspondence to the simulator binary
  is unknown. A separate native Wasm constructor control on C4D2 iPhone Simulator Safari 26.5
  on iOS 26.5 (WebKit 8624.2.5.10.4) reproduced stronger allocation pressure with larger
  declared maxima at one 64 KiB page per memory. Single-memory growth controls reached
  384 MiB. Those observations cover shared Wasm memory constructor pressure. Native fixed
  versus growable shared-buffer measurements, resident memory, and a physical iPhone result
  for the filesystem change are unknown. The durable internal results are under
  `/work/reports/goals/iphone-memory-ceiling/` in `probes/RESULT.md` and
  `runtime-audit/RESULT.md`. [Waffle change and test evidence](https://github.com/waffle-computer/kernel/pull/461)
  and [empty-tree and blocked-guest controls](../packages/waffle/tests/filesystem-lazy-backing.test.ts).
- **Cost.** A Worker missing a new segment uses the owner request path until it receives the
  attachment. A synchronously blocked Worker can continue on that path.
- **Removal check.** Keep lazy allocation. Retire the Safari-specific rationale when matched
  zero-length growable and fixed-buffer controls show the declared maximum no longer consumes
  upfront reservation on supported Safari targets. Record native macOS, iOS Simulator, and
  physical iPhone separately and check first use and same-page disposal.

## Fixed views of growing Wasm memory

- **Site.** `memoryViews()` attempts `toResizableBuffer()` where allowed. If it is absent
  or throws, the helper reacquires `memory.buffer` and rebuilds views when its identity
  changes. Callers that forbid conversion use the same refresh path by contract.
  [View helper](../packages/waffle/core/memory-views.ts).
- **Evidence.** Compatibility behavior. Bun Worker controls grow real shared Wasm memory
  from another agent and compare fixed views with kept growable ones. The unshared
  `grow(0)` control proves detachment at unchanged length. It covers a different case
  from the [receiving-worker hypothesis in issue 306](https://github.com/waffle-computer/kernel/issues/306).
  The browser versions and OS that lacked conversion or threw are unknown, as is the scope
  of that hypothesis in Waffle. [Kept-view change and results](https://github.com/waffle-computer/kernel/pull/528),
  [view tests](../packages/waffle/tests/memory-views.test.ts), and
  [other-agent growth control](../packages/waffle/tests/fixtures/stable-memory-reader.ts).
- **Cost.** A buffer getter for each fixed read. The cached byte view and DataView also check
  buffer identity and rebuild on change.
- **Removal check.** Retire the optional fallback when all supported engines safely convert
  every conversion-enabled memory shape that Waffle uses. Repeat shared growth across an
  actual receiving Worker and verify new-range access, bounds, and unshared detachment.
  Keep the conversion-forbidden contract and its controls.

## COOP navigation in Playwright WebKit tests

- **Site.** `navigateTestPage()` installs a temporary exact-URL route for the real document.
  The handler falls through to existing handlers and the network. It is test infrastructure.
  [Navigation helper](../packages/waffle/testing/browser-navigation.ts).
- **Evidence.** Reproduced before fixture evaluation on Ubuntu with Playwright 1.64.1,
  WebKit 2370 (27.2). The Ubuntu release is unknown. The fresh-context control recorded
  the provisional page being cancelled before the document request was reported.
  The routed control passed 2,500 navigations.
  Reported as WebKit 325840 with a proposed upstream fix. Actual macOS and iOS Safari scope
  is unknown. [Waffle results](https://github.com/waffle-computer/kernel/pull/374),
  [WebKit report](https://bugs.webkit.org/show_bug.cgi?id=325840), and
  [upstream patch](https://github.com/WebKit/WebKit/pull/75569).
- **Route follow-up.** PR 572 replaced a predicate that made Playwright intercept every
  request. Two hosted bootstrap controls failed while an arrival reply coincided with
  route removal. The exact Playwright failure mechanism remains suspected. The unchanged
  control failed to reproduce it in 275 local runs. The exact-URL route is the Waffle
  correction. [Route change](https://github.com/waffle-computer/kernel/pull/572) and
  [serial CI evidence](ci-flakes.md#webkit-drops-in-the-browser-serial-job-2026-11-11-to-2026-11-21).
- **Cost.** One intercepted document request. Playwright temporarily disables HTTP caching
  while the route is installed.
- **Removal check.** Verify that a supported Playwright build contains the upstream
  same-navigation fix. With the route disabled, run the retained fresh-context COOP stress
  control and complete serial suite. Preserve isolation checks, real response and abort
  outcomes, and the missing-arrival control.
  [Navigation removal procedure](../.internal/webkit-navigation.md#remove-after-the-official-engine-fix).

## Reservation and thread qualification

[Named workload qualification (#284)](https://github.com/waffle-computer/kernel/issues/284) owns broader
workload and device measurements. See the [thread runner](../docs/threads-runtime-runner.md)
and [reservation measurements](reservation-defaults-later.md) for the respective scope.
[Waffle PR 272](https://github.com/waffle-computer/kernel/pull/272) is closed as superseded.
Omitted `sharedMemory` still selects the unbounded default on every engine, with no browser
classification or startup probe.
