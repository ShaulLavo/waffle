# CI failures observed during 0.0.127

Status: Approved follow-up.
Keep the original assertions, and keep any deadline that is itself the behavior under test.
Fix deterministic causes before changing bounds. A fixture's own wait may become a generous
hang cap, since tests check outcomes, not durations.

## Terminal input notification

`packages/waffle/tests/terminal-control.test.ts:477`, test
`input observations wake and join on data, cancellation, and lock-only release in another Session`.
CI run 43396082672, attempt 1, package job 131790440640 expected the notification sequence
to change after the wait returned success, but it remained 0. The test passed in attempt 2
and in 25 focused PC repetitions. GPU publication changes do not touch this code.

Reproduce with `bun test packages/waffle/tests/terminal-control.test.ts --test-name-pattern 'input observations wake and join' --rerun-each 25`.
Inspect the observation wake and cross-session lock release ordering. No cause is confirmed.

The terminal pass on 2026-11-13 confirmed a test ordering error, fixed in
[PR 504](https://github.com/waffle-computer/kernel/pull/504). `InputBuffer.unlock()` stores the
unlocked token and notifies lock waiters before clearing contention and incrementing the
notification sequence. `InputObservation` waits on both words and joins the losing native
registration. Its successful lock wake can therefore return while the sequence is still 0.
The original assertion read that later sequence without waiting for its publication.

The worker fixture now pauses after the real lock notification and before the sequence
increment. With the original assertion, commit `f31046a9` deterministically fails with
`Expected: not 0`, matching attempt 1's original log. The corrected test requires a successful
observation while the lock is zero, the sequence is unchanged and no bytes are available.
It then releases the worker, joins its release acknowledgement and retains the original
sequence-change assertion. Data, cancellation and single-use assertions remain. No runtime
code or retries were added, and no deadline or bound was increased. New barrier joins use
the test file's existing bounded-wait helper.

Fail-before and pass-after use
`bun test packages/waffle/tests/terminal-control.test.ts --test-name-pattern 'input observations wake and join'`.
Exact logs and resource records are retained outside the repository at
`/work/reports/ci-flakes/terminal-order-20261113/`. Validation passed on the PC through the
shared heavy runner: 100 forced repetitions, all 165 terminal tests, the full package suite
with 8,751 passes, 188 skips and no failures, all 90 CI path tests, package preparation,
repository quality checks and artifact size reporting. The earlier 25 unreproduced repetitions
remain historical evidence. Independent review and GitHub CI are owned by the parent.

## Allocation completion before dispatch response

`packages/waffle/tests/page-runner/host-drive.test.ts:860`, test
`allocation may settle before its dispatch response but cannot return early`.
CI run 43396082672, attempt 2, package job 131818297535 expected exit 0 but received 1.
The test took 190.91 ms. The fixture uses an 80 ms case budget and 35 ms cleanup timeout;
contention is a possible explanation, not an established cause. It passed in attempt 1
and in 25 focused PC repetitions. No assertion or bound has been changed.

Reproduce with `bun test packages/waffle/tests/page-runner/host-drive.test.ts --test-name-pattern 'allocation may settle before its dispatch response' --rerun-each 25`.
The original test passed another 25 focused PC repetitions on 2026-11-13. The CI log
retains only exit 1, not the case result or failure phase, so contention remains unproved.
A deterministic probe held the logical clock at 100 ms until task completion and advanced
it to 181 ms before the dispatch response returned. The unchanged success assertion failed
with exit 1. Its case body was `{ status: "fail", error: "Error: Host setup/body timed out" }`;
teardown passed, the allocation was recorded, and the name was never returned.
This proves that accepted task completion does not override the body deadline. It does not
establish which phase expired in the historical CI run.

The fixture now holds the allocation response with an explicit promise after both reports
are accepted. The ordering test controls the clock and checks that no name returns while
that response is held. It releases at 79 ms for success and exactly 80 ms for body failure,
retaining the original 80 ms case budget and 35 ms cleanup timeout. Assertions retain the
case body, teardown, ledger, run completion and cleanup. The full suite result accompanies
any exit mismatch. Runtime code is unchanged.

Fix: [PR 505](https://github.com/waffle-computer/kernel/pull/505). Both boundary cases passed
25 repetitions each, and all 159 host-drive tests passed. Package preparation, quality and
size checks passed. The full package-suite result is recorded in the PR.
Probe patch and exact logs are retained outside the repository at
`/work/reports/waffle-ci-flakes/allocation-20261113/`.

## GPU terminal reason selection

`packages/waffle/tests/gpu-service-failure-browser.ts:153`, through `joinedBaseline:422`,
failed on both attempts of CI run 43387453391. The message was
`GPU service failure open waiter or rings not terminal`. All terminal fields were set:
one grant selected revoked reason 4 instead of the required service reason 5.

A deterministic GPU-only regression reproduced the cause without a filesystem.
The display owner published revocation before settling exposed opens, allowing the guest
to select reason 4 first. [PR 498](https://github.com/waffle-computer/kernel/pull/498) moves settlement
before revocation publication. Its regression and both hosted browser groups passed.
Keep the exact browser assertions. Check for recurrence after this fix, rather than classifying
the historical race as an unresolved timing failure.

Original job logs and browser protocol artifacts remain attached to the named GitHub runs.
Local reports are under `/work/reports/wasm-performance/next-speed/readlink/landing/`.

## WebKit drops in the browser (serial) job, 2026-11-11 to 2026-11-21

Survey of every attempt of the 400 CI runs created since 2026-11-09 found 23 failed
`browser (serial)` jobs. The serial group runs one runner process at a time
(`scripts/test-browser.ts`), so pages or contexts from different runners are never alive
together. No job logged a kernel OOM kill, and the only WebKit `crash` events came from one
runner, fixed below. There is no single common cause. The failures sort into these classes.

Bootstrap arrival, missing control (`tests/page-runner/bootstrap-arrival-browser.test.ts`):
runs 44458468086 (job 135341119555) and 44863392930 attempt 2 (job 136729953309) failed
inside Playwright with `Object with guid response@... was not bound in the connection`,
an uncaught error from a context `response` or `requestFinished` event. Only the missing
control sends its arrival reply (410) while the navigation is still removing the WebKit
COOP admission route. That route used a predicate. Playwright cannot serialize a predicate,
so it intercepted every request on the page and reported the arrival fetch to the client.
The admission route now uses an exact-URL RegExp that Playwright matches in its server,
so other requests are no longer intercepted and reported. 275 runs of the unchanged missing
control never reproduced the error on the PC, including six concurrent copies on one core, so
the exact Playwright mechanism is unproven. Gating the 410 on navigation completion instead brought back the keep-alive
script-probe timeout (6 of 30 runs on one core), so the test keeps its `Bun.sleep(1)`.
Run 43897086084 (job 133411378090) is that earlier timeout.

Running member reuse, WebKit page crash during `runningMemberReuse` with 4 pages
(`{"engine":"webkit","crash":true}`, then `Target page, context or browser has been closed`):
runs 44379349283, 44451516070 and 44459103051, all before PR 550 moved the busy case into a
fresh browser. No recurrence since.

Browser controls, `tests/page-runner/browser-controls-runner.ts webkit --prepared`, one
control each time, all different:

- peer-storage, `collector-failure`, `AbortError: The connection was closed.` on the
  `indexeddb: contested open waits and reads flushed data` group: run 44863392930 attempt 1.
- canonical-ownership: `Process browser resource closure did not settle during teardown`,
  twice, from `process-recycling-browser-runner-control.ts:20`, through the 5 s
  `BrowserRunnerLifecycle` cleanup cap: run 44150624471 (job 134281761723).
- worker-capability-in-flight-loss: jobs 132073113045 and 131228509004 deliberately
  navigated away while the registration settlement was held. Both then reported an
  unconfirmed registration and hit `script probe timed out` during independent cleanup
  verification. The deliberate navigation is part of the control. The logs do not
  establish a browser page closure. [November 13 job](https://github.com/waffle-computer/kernel/actions/runs/43479634957/job/132073113045) ·
  [November 12 job](https://github.com/waffle-computer/kernel/actions/runs/43231333992/job/131228509004)

  Linux WebKit 2370 reproduced the failure in the worker-capability control family on
  one CPU core. The verification document had already read the root worker identity.
  It blocked while unregistering fixture workers, with its page open and browser
  connected. The verification document now reads the registration map and identities.
  Its disposable browser context owns teardown, and the control requires confirmation
  of both session and browser closure. The verification page rejects any added call to
  `unregister()`. The finish document still exercises the actual cleanup logic, and the
  in-flight control still requires an unconfirmed registration attempt.
- framework-extra: `Registered framework context closed timed out`
  (`page-runner/framework-host.ts:732`): run 43394478779.
- host-deadline-teardown: `Body timeout extension changed the independent teardown clock`
  (`page-runner/host-drive-controls.ts:146`): run 43072689064.
- command-notification-complete, WebKit: `collector-failure` with `heartbeat-lost` and `Process
  browser resource closure did not settle during teardown`: run 45093449673 (PR 607). Browser
  pid 98750 launched at 01:27:43.7. The page sent no heartbeat for the 10 s budget while each
  sibling notification control finished in about 1.5 s, and graceful close then took 12 s
  (01:27:57.2 to 01:28:09.4) before WebKit exited with code 0. Every busy wait in the
  notification command runs in a worker, not on the page's main thread, so this looks like a
  stalled WebKit content process rather than a slow test. Not reproduced on the PC
  (2026-11-23): 120 runs of this control alone, 4 at once, and 60 runs of all 13 WebKit
  notification controls, 4 at once on 2 CPU cores, all passed. Next step if it recurs: run the
  control with `DEBUG=pw:protocol` and WebKit stderr, and record which worker or scenario was
  active when heartbeats stopped.

The link runner hit `evaluate: Target page, context or browser has been closed` in
run 44729859695, attempt 1. Navigation returned before evaluation began. The runner had
no listeners for Playwright's `close` or `crash` events, so the error does not identify the
lost target. Run 44132865705 failed the `group cleanup` assertion on a branch that checked
the group without waiting for its exit-lock proof. Linux WebKit 2370 passed 24 ordinary
link runs and another 24 on one CPU core. [Link failure](https://github.com/waffle-computer/kernel/actions/runs/44729859695/attempts/1) ·
[Group cleanup failure](https://github.com/waffle-computer/kernel/actions/runs/44132865705/attempts/1) ·
[PR 548](https://github.com/waffle-computer/kernel/pull/548)

Others were branch-specific or appeared only once: process-recycling
`stale checks leave the entire directory untouched` (two runs on one branch,
43672756188 and 43676204297), publication-cross-tab (43609712880, 43203653200),
storage (43976877773), asset-load-recovery (44712567168, fixed below), notification-fairness
(44451516070).

The canonical-ownership failure only recorded two expired resource-close waits. The
framework-extra failure recorded a different wait, `Registered framework context closed`,
after the fixture's WebDriver session deletion succeeded. Compare those waits with the
native process start and exit records before changing a hang cap. The link runner now
records its navigation or evaluation phase, page events, and WebKit stderr. If evaluation
reports a closed target while the page stays open and the browser stays connected, collect
`DEBUG=pw:protocol` for that runner and look for the active WebKit target's destruction or
provisional target commit.

## Failures seen during the 2026-11-22 performance lane

Each passed on rerun with no code change, and none touches the code those PRs changed.

- `tests/threads-runtime-browser-runner.ts webkit` failed `sibling descriptor reuse`
  (`tests/threads-runtime-fd-browser.ts:188`, a 15 s `until` cap) on PR 598, run 45003846225
  attempt 1; attempt 2 passed. The runner started at 08:47:16 and failed at 08:47:37, so a
  one-byte write on the reused descriptor did not complete in 15 s: a hang, not a slow run.
  Not reproduced on the PC (2026-11-23) with a local threads fixture and
  `--case fd-read --case fd-write`: 100 runs, 4 at once, then 60 runs, 4 at once on one CPU
  core (slowest 9.1 s), all passed. The case ran on the deleted thread service; the
  `fd-read` and `fd-write` cases now run on the default launcher, and their runner has no
  sibling descriptor reuse step.
- `tests/page-runner/gpu-async-controls-runner.ts --ci chromium webkit` failed with
  `host-body-failure` on main ecf82eee, run 45003278103 attempt 1, with `Wrong negative C
  assertion: --corrupt-range`. It recurred for `--malformed-map` in run 47312742410, and the
  cause is now found and fixed: see "GPU completions terminal decision" below.

## WebKit IndexedDB page crash, 2026-12-04 (fixed)

Run 47418842800 (job 145341688090, PR 941 at fd9340c9), browser matrix,
`testing/storage-browser-runner.ts webkit`: "IndexedDB independent workspaces never observe each
other's files" failed when the WebKit page crashed (`page crash` in the case diagnostics, right
after it loaded `/fs-worker.js`), then `evaluate: Target page, context or browser has been
closed`. Run 47517414591 (job 145665943193) failed the same way in "IndexedDB reports a future
control schema over a superblock at a key extending slot 0 as an I/O error".

**Cause.** WebKit bug 316265, fixed upstream in 324808@main (2026-10-27) but not in any Playwright
WebKit build yet: Playwright's newest roll is based on WebKit from 2026-09-17. WebKit delivers a
Worker's IndexedDB replies on the main thread. For a commit, the old
`IDBConnectionProxy::didCommitTransaction` takes the Worker's transaction into a local reference,
posts `didCommit` to the Worker, and only then drops that reference. The storage cases run the
filesystem in a dedicated Worker, so the kernel Worker is nested and its owner terminates it from
a worker thread as soon as the kernel answers `dispose`, or a failed `init`. Under CPU load the
main thread can still be between that post and that release when the kernel has seen `complete`,
closed the volume, replied, and been torn down. The main thread then drops the last reference and
destroys a Worker-owned `EventTarget`, and `EventListenerMap`'s thread-affinity `RELEASE_ASSERT`
aborts WebContent. The main-thread stack in the core dump: `abort` ← `WTFCrashWithInfo` ←
`EventListenerMap::releaseAssertOrSetThreadUID` ← `EventTarget::~EventTarget` ←
`IDBTransaction::~IDBTransaction` ← `IDBConnectionToServer::didCommitTransaction` ←
`WebIDBConnectionToServer` IPC. Playwright's `libWPEWebKit` is stripped, so the frames were named
from the file and function strings each `WTFCrashWithInfo` call passes, and from
`IDBConnectionProxy`'s member offsets. WebKit reports the crash only after the core dump is
written, 85 to 190 s later with the large Wasm reservations, so the page looks hung until then.

**Fix.** Before the kernel sends a message that lets its owner stop it, it waits for one
main-thread round trip (`vfs/worker/main-thread-grace.ts`, `navigator.locks.query()`, which WebKit
answers through the main thread). Those messages are the `dispose` reply, a failed `init` reply,
and the `owner-lost` notification after a cooperative takeover, which follows that takeover's
receipts. The main thread runs one task at a time, so an answered round trip proves that every
IndexedDB reply the kernel had already observed has finished its delivery there, the same
guarantee as an RCU grace period. It says nothing about replies the kernel has not observed
yet. The wait is bounded at 1 s. A scope without Web Locks, a rejected query, or one still
unanswered by then lets the message go out with no ordering guarantee at all, so a stuck lock
manager can't hold disposal. The workspace catalog read now settles on its transaction's
`complete`, so its commit is observed too. `tests/kernel-main-thread-grace.test.ts` and the
takeover case in `tests/vfs-owner-review-regressions.test.ts` hold the ordering.

**Evidence.** WebKit 2370 with the runner, WebKit and `stress-ng --cpu 8` pinned to 4 CPUs:

- Before (main with the per-case browser log): "IndexedDB independent workspaces never observe
  each other's files" crashed 4 times in 200 runs, every time with the stack above. The five
  "reports a future control schema over ..." cases passed 375 runs (75 each); that family
  crashed once in CI but did not reproduce here.
- After: "independent workspaces" passed 600 of 600 runs, and the five failed-open cases passed
  750 of 750 (150 each). No WebContent process aborted.

Each storage case keeps its `pw:browser` log in its failure report: WebKit's stderr, with
`WEBKIT_DEBUG=Process,MemoryPressure`, and the browser's exit. A page crash also records the host's
free memory. Reproduce with, from the repository root:

```sh
stress-ng --cpu 8 --taskset 0-3 &
taskset -c 0-3 env STORAGE_TEST_FILTER="IndexedDB independent workspaces" STORAGE_TEST_REPEAT=200 \
  bun packages/waffle/testing/storage-browser-runner.ts webkit
kill %1
```

The runs above exercise disposal only: the two case families named there. The failed-`init` and
takeover paths are covered by unit tests, not by loaded browser runs.

Not covered: replies the kernel stops waiting for before they arrive can still be answered while
its Worker is torn down. One case is an open cancelled by a disposal during an abandoned startup.
Another is a failed IndexedDB operation: `runTx` (`vfs/diskfs/idb-disk.ts`) settles on the
transaction's `error` event, before WebKit delivers the abort that follows. Each needs a teardown
racing that reply. Both go away once Playwright ships a WebKit with 324808@main.

## Known cleanup limit

`tests/process-root-navigation-diagnostic.test.ts` collector tests: after the 40 s readiness
cap, cleanup sends the collector SIGTERM (its handler stops the child it spawned), waits 10 s,
then kills the collector's group and the child named by the test or by `collector-owner.json`.
If the collector itself hangs after spawning the detached child but before writing that record,
the child survives. `collectChild` spawns and writes the record in one synchronous step, so this
needs a hang inside that step; on main any readiness timeout leaked the child. A complete fix
would have the collector pass the child's PID to the test before it can be lost, for example
by writing the record from a spawn wrapper that runs first.

## Network watch scheduler count, 2026-11-25

`packages/waffle/tests/net-host-watch.test.ts:189`, test
`onNews wait loops never hand their callbacks to guest-replaceable schedulers`, failed once in a
full local `bun run test` on the PC under load while preparing PR 629 (which touches no network
code), then passed 4 times out of 4 alone with
`bun test packages/waffle/tests/net-host-watch.test.ts`. The test counts promise callbacks handed
to scheduler hooks, so other work on the same event loop could plausibly add a count. No cause is
confirmed and no CI run has shown it yet. Next step: rerun it with `--rerun-each 50` next to a
CPU-heavy test file and read which callback was counted.

Update 2026-11-26 (PR 655): it fails every time on main, not just under load, when it runs right
after the multitab file: `bun test ./tests/multitab-unit.test.ts ./tests/net-host-watch.test.ts`
gives 66 pass and 1 fail, and the file alone passes 8 of 8. The likely cause is a timer or promise
callback left by a closed multitab tab (lease, heartbeat or idle timers) that lands inside the
test's window, where it patches `Promise.prototype.then`, `queueMicrotask` and `setTimeout`. Next
step: count which callback the patch sees in that pairing, then make the test ignore callbacks
queued before it starts, or make tab close cancel every timer it owns.

## Firefox broker release idle reacquire, 2026-11-26

`packages/waffle/testing/storage-release-browser.ts:123`, case
`firefox indexeddb: broker release idle immediately reacquires in another Worker`, failed in the
"Browser and libc" job of main push run 45788497017 at 8bd8e7824 (PR 646) with
`broker release idle: TransactionInactiveError: A request was placed against a transaction which is currently not active, or which is finished.`
The same failure hit PR 662's run 45838212343. In main's run the `maintenance` variant and the
Chromium and WebKit runs of this case passed. The case runs 8 parallel chains of 8 release trials; each trial releases an
IndexedDB database in one Worker and reopens it at once in another. The error means some request
was queued on a transaction after it committed, likely an await between a transaction's creation
and its request inside the release or reacquire path, which Firefox commits sooner than the other
engines under load. No cause is confirmed.

It did not reproduce on the PC: 18 of 18 Firefox runs passed with PR 662, 8 with
`STORAGE_TEST_REPEAT=8` and 10 more pinned to 2 cores with `taskset -c 2,3`. Next step: run
`STORAGE_TEST_FILTER='broker release idle' STORAGE_TEST_REPEAT=50 taskset -c 0 bun packages/waffle/testing/storage-browser-runner.ts firefox`
and add the trial number and the failing request's stack to the chain's rejection, so the
request placed on the finished transaction can be found.

## Subprocess tests under Bun's 5 s default, 2026-12-03

Two tests failed on the PC at the 5 s default timeout while the host load average was about 48:
`packages/waffle/tests/network-lookup-node.test.ts` ("native Bun embedders use lookup through
prepared Node package exports", 5,013 ms) and the `beforeAll` hook of
`packages/waffle/tests/preview1-socket-libc.test.ts` ("(unnamed)", 5,002 ms). The first runs
`bun --eval` through `execFileSync`. The second compiles `socket.wasm` with clang when
`WAFFLE_LIBC_FIXTURES` is unset. Both ran inside 41 network test files run together under the
heavy runner, and both passed 3 of 3 when run on their own (about 1 s). Neither checks a duration.
Next step: give each subprocess a generous explicit hang cap instead of the 5 s default.

Again on 2026-12-04, during the full `bun run test` gate for PR 941 under the heavy runner:
`packages/waffle/tests/runtime-facade.test.ts`, "a rejected disposal fence retains consumers,
relays, filesystem ownership, and the page guard", timed out at 5,000 ms. Bun then killed its
`evalPageReport` page subprocess (exit 143). The file passed 82 of 82, 3 times out of 3, on
its own.

Fixed. The page uses about 40 to 55 ms of CPU and waits on nothing; with fault injection it
never blocks. A cold Bun or Node child that loads Waffle's source costs 50 to 400 ms of CPU, so on
a contended runner it waits for a core, and Bun's 5 s default or a child limit of 2 to 5 s acts as
a timing check. `tests/subprocess-caps.ts` now gives each of the 48 test files that start a
subprocess a 30 s default (`SUBPROCESS_TEST_MS`), and every child limit under 20 s becomes
`CHILD_LIMIT_MS` (20 s), inside the test's cap, so a hung child is still killed and reported.
Bun applies the test timeout to synchronous spawns too, so `execFileSync` callers need no
rewrite. Repro, base 42c55308 and head interleaved, the whole test process tree under
`systemd-run --user --scope -p CPUQuota=N%`:

- The nine files with tight child limits, at 5%: base failed 20 tests in each of 3 runs, the
  head 0 in each of 3 (after the orphan fix below).
- All 48 files, at 10%: base failed 6 and 5 tests in 2 runs, the head 0 and 0.

The `preview1-socket-libc.test.ts` hook already has a 120 s cap on main.

Lead, owned by PR 980: over a sequential `bun test ./tests` the test process grows from about 42
to 240 threads and 1.5 to 2.5 GiB. A synchronous in-process test,
`tests/terminal-read-fds.test.ts` "real WASI fd 0/1/2 reads and readiness share one foreground
input cursor", ran 29 s late in such a run on 2026-12-05 (PR 921's gate) and passed 7 of 7, 5
times out of 5, on its own. Stalls of the whole process, not of one subprocess, fit that growth.
PR 980 found the thread and descriptor growth: three shared fixtures registered `afterEach` as
they loaded, so only the first test file that imported each one tore down its Workers.

## Asset-load recovery worker wait, 2026-12-03

`packages/waffle/tests/asset-load-recovery-browser-runner.ts:147` failed again in run
47006731820 (Chromium, "Browser and libc"): after the wait for three worker errors,
`failures.length` was 0, not 1. Fixed. All four of the runner's waits passed an async
predicate to Playwright's `waitForFunction`. Playwright 1.64 sees a truthy Promise on the
first call and settles with whatever that Promise resolves to, so each wait read the page once
and never polled. The wait for one failure could therefore return before the missing-worker
404 error arrived. The fixture now exposes a synchronous `progress()` and the waits poll it.

Holding the `/missing-worker.js` 404 for 300 ms failed the old runner 5 of 5 times with the
same `0 !== 1` and passed the fixed one 5 of 5. On one CPU core shared with a busy loop, the
unmodified old runner failed 1 of 20 runs and the fixed runner passed 40 of 40.

The same mistake hid in two lock waits on `navigator.locks.query()`, which has no
synchronous form, and in the VFS benchmark's W5 ownership wait, whose named predicate returned
a Promise. The listener and benchmark waits now poll from the host with
`testing/page-wait.ts` `untilObserved`. Each sample races one deadline, and a sample that
settles at or after the deadline fails. The cross-tab page interface's wait is now
`waitForCondition`: the desktop driver polls through `untilObserved` with the same 30 s
default as before, and the native driver keeps its 30 s per-evaluation deadline. With the
lock request started 1 s late in Chromium, the old waits returned after 7 and 9 ms with no
request queued, and the old cross-tab control still passed. The fixed waits returned after
about 1,012 ms with the request queued.

`testing/page-wait.ts` is now the only direct caller of Playwright's `waitForFunction`.
Its `waitForPageCondition` takes only a `(arg) => boolean` predicate, so `check:tooling`
rejects async functions, Promise-returning arrows, `unknown` results and string expressions
(`tests/page-wait.test.ts` holds `@ts-expect-error` controls for each).
`tests/wait-for-function-predicates.test.ts` fails when any other package test, testing, tooling or
script file contains the text `waitForFunction`. It catches accidental use, the name written
plainly. Escaped, computed or reflected spellings are deliberate evasion and a non-goal. An
earlier parser-based version of this guard parsed every file and ran past Bun's 5 s default
under a load average of about 33 (1 of 19 unit-set runs on head 13585721). The text scan has a
60 s hang cap.

## Host-storage browser controls, 2026-12-03

During PR 788's local gates (PC, load average about 12 to 45),
`tests/page-runner/browser-controls-runner.ts` failed host-storage controls with
`collector-failure` in 3 of 4 branch engine runs: Chromium `host-storage-pass`, `-ordinary`,
`-delayed` and `-recovered`, then WebKit `host-storage-late` (`Incorrect accepted ledger`) and
later `host-storage-slot`. A different control failed each time. Base commit f64b564d passed both
engines once. These controls import none of the files PR 788 changes, and every framework
control passed on both engines. Next step: run the `host-storage` controls alone 20 times on one
core and record the collector's first failure evidence.

The `host-retry` failures below looked like this family, but they have their own cause, now fixed
(next section). The `host-storage` failures here are still open: with that fix applied, the same
four Chromium controls (`-pass`, `-ordinary`, `-delayed`, `-recovered`) still failed together in
one of three `host-` runs pinned to 4 cores at load average about 115. Each failed with
`group-timeout` in the `list` group, followed by `SENTINEL_CHANGED` in `cleanup-finish`.

Lead for the next owner: the family appears whenever two control suites share one machine. Four
concurrent Chromium suites failed `host-storage-live`, `-late`, `-policy` and `-blocked` in all
four runs (`Incorrect accepted ledger`, `Actual pre-admission receiver guard was not exercised`).
Two concurrent `chromium webkit` suites, one on each commit, each failed about 40 controls in the
same families on both engines, with IndexedDB `NotFoundError` and `Foreign` page errors in
`cleanup-finish`. One suite alone at the same load passed them. CI runs the Chromium and WebKit
control processes at the same time, so look for storage or ledger state the two share.

WebKit A/B on 2026-12-03 (PC heavy runner, several WebKit control sets in parallel): the
`host-storage` controls alone, alternating commits, failed 8 of 15 runs on ff89b4bb and 4 of 15 on
33d38dc0, mostly `group-timeout` in the `list` group and `Incorrect accepted ledger`. The older
commit fails at least as often, so PR 801 did not introduce it; the cause is still unknown.

## Host controls collector-failure after teardown, 2026-12-03

Chromium `host-retry` failed on main 5185e429 (job 144089857577) and on PR 821 (job 144273577140).
The body and teardown passed, then the host collector failed with `TimeoutError: The operation
timed out.` (`collector-failure`). In the PR 821 evidence, cleanup command 13 (the retirement
probe) spent 625 ms in `script-dispatch` and command 14 was still there when the 2000 ms teardown
deadline fired. Those are trivial evaluates that normally return in a few milliseconds.

Cause: the controls pool runs four Chromium controls in one Bun process, and `PlaywrightDriver`
used Playwright's own result protocol for `script()`. That protocol wraps every array element
and object field in its own object and decodes them synchronously on the host. `host-array` and
`host-array-mismatch` return a 196,608-element array, and they are scheduled next to `host-retry`.
Their decodes block the shared event loop: 354 to 555 ms per stall on 4 cores
(`taskset -c 0-3`, the `host-` controls), and only while those two controls run, with `host-retry`
co-scheduled. A full Chromium suite with an event-loop lag monitor showed no other stall of
100 ms or more. Evaluate replies for the other controls queue behind the decodes while their
deadline timers still fire, so retirement misses its teardown budget. Synchronous stalls injected
into the same window do not reproduce the failure, because they also delay the timers.

Reproduction: in one process, run `hostControl("chromium", "retry")` while eight large-result
`driver.script` calls on two other Chromium drivers start at the moment the host delivers its
verdict. Alternating commits through the PC heavy runner, the old driver failed 10 of 20 runs:
6 with the exact CI signature, 2 with `driver-lost` before retirement, and 2 with `heartbeat-lost`.
The fixed driver failed 1 of 20, with a `list` navigation timeout that happens before the burst
starts. Unforced `host-` control runs passed on both commits: 40 runs at 4 cores per Chromium and
WebKit pair, and 24 at 2 cores. The unforced CI rate is too low to measure locally.

Fix: the driver's page function returns `JSON.stringify({ value })` and the host decodes it with
one native `JSON.parse`. This is the shape WebDriver returns, so local runs now share
`SafariDriver`'s value semantics. The same array answer takes 16 ms with a 5 ms worst lag,
against 330 ms and about 160 ms before. On 4 cores, the worst stall in the `host-` controls fell
from 555 ms to 53 ms. `tests/page-runner/playwright-driver.test.ts` locks the transport.

## Relay rejected connect skipped pending on WebKit, 2026-12-03

`packages/waffle/tests/network-relay-browser-runner.ts webkit` failed once on main 286da8ec with
`Rejected connect skipped pending`. Cause found: a race in the test's guest worker
(`tests/network-relay-worker.ts`), not a product bug. After `host.connect()` the page records the
handle as pending and starts the helper's connector one microtask later; the worker then checks
that a zero-length write returns AGAIN. Nothing held the connector until that check, and only the
first connect was gated. WebKit uses the WebSocket carrier, so the denial arrives after one
loopback handshake, and a worker descheduled for those few milliseconds sees ERROR instead. A
300 ms spin between `connect` and the check fails 6 of 6 runs with the CI message. Unmodified main
passed 20 of 20 locally, so the race is rare without that widening.

Fixed by the PR that adds this entry: every helper connect waits for its own turn, which the
worker grants by posting `pending` after each pending check in `open()` and `rejected()`. Turns
are released on disposal.

## Reporter page-unresponsive control, 2026-12-03

In the same Chromium run, the separate reporter control `page-unresponsive` failed with
`expected page-unresponsive, got [{"group":"list","category":"host","detail":"Error: navigation
timed out"}]`. It runs through the reporter, not the host-storage controls, so reproducing it
needs its own control filter.

## Relay WebTransport browser rows, 2026-12-03

Seen in `packages/waffle-relay` `test:conformance:webtransport` (Chromium, TypeScript server) on
the PC heavy runner, while #785 was in review.

**Generic writable stop after a header rejection.** `g5.wt.negative-not-allowlisted` failed once in
17 full browser runs, and `g2.wt.missing-window` once in 4 more with the host load average at 40 to
50. Run alone, `g5.wt.negative-not-allowlisted` passed 25 of 25 and then 20 of 20, while
`g2.wt.missing-window` failed 1 of 20 with the same signature at a load average near 40. In both, the header write succeeded, the rejection reply
and FIN arrived (`readable: "fin"`), and the writable side ended with
`stopped:NetworkError: The stream was aborted by the remote server` instead of `stopped:1`, so the
shared `expectServerEnded` check failed. In a net log of 11 full runs (no repeat), every
STOP_SENDING and RESET_STREAM the browser received carried a mapped WebTransport code (1 to 4).
So the server sends its code, and Chromium sometimes surfaces the stop without it.

`g1.wt.limit` looked similar, but it has a different, confirmed cause, fixed in #785: the stop
arrived before the header write left the browser, and the readable side's RESET_STREAM carried the
code. That fallback (`resetOnWriteFailure`) does not apply to these two rows: their write did not
fail, and their readable side ended with FIN, so it carries no code. The rows accept only the
exact Chromium abort described below.

Cause (2026-12-03): Chromium. When the network service receives STOP_SENDING it sends
`OnReceivedStopSending(id, code)` on the client pipe and closes the stream's outgoing data pipe in
the same step. If the tab's main thread is busy while the refusal's FIN and the stop both arrive,
it handles the outgoing pipe's closure before the stop message; `OutgoingStream::OnPeerClosed`
errors the writable with the generic abort and forgets the stream, and the coded message is then
dropped. A page that blocks its main thread for 300 ms after the header write turns both rows into
5 of 5 failures with this exact signature. Upstream candidate in
`/work/reports/upstream-bugs/README.md`.

Sending the stop first is not an option. Firefox 157, our Playwright pin (Firefox 158 has shipped),
tears down both halves of a bidirectional stream on STOP_SENDING (Gecko Bug 2078344, fixed in 160),
so the unread refusal reply is lost and every refused connect reports ECONNRESET. In a 20-run
matrix per cell, Firefox read the reply and FIN 40 of 40 times when the server sent reply, FIN,
then stop, and lost the reply 40 of 40 times when the stop went first. Chromium kept code 1 in 40
of 40 stop-first runs, but with reply, FIN, then stop it reported the code-less abort in 5 of 20
plain runs and 20 of 20 runs with the 300 ms block. No order satisfies both browsers, so the TS
server keeps reply, FIN, then stop. The browser client never reads the stop code, so Chromium's
half is not user-visible.

`expectServerEnded` therefore accepts exactly two writable endings: `stopped:1`, and
`stopped:NetworkError: The stream was aborted by the remote server`, the one string this Chromium
bug produces. `readable: "fin"` and `extraBytes: 0` stay required, so a lost reply, a reset
readable or trailing bytes still fail the rows.

**Chromium renderer SIGSEGV.** `g6.client.paused-reader-webtransport` (published client, 1 MiB
push into a paused 16 KiB reader) ended two of four full runs with `FATAL ... evaluate: Target
crashed` at a host load average of 40 to 50. It passed in about 20 earlier full runs. systemd
recorded both crashes as `chrome-headless-shell` 1248 `--type=renderer` SIGSEGV (`SEGV_MAPERR`),
at 08:55:00 and 08:57:20 on 2026-12-03, with an identical stack whose top frame is
`chrome-headless-shell+0x787d8a3`. No OOM kill was logged. The earlier renderer crash in the 64 MiB
WebTransport download has the same signature. Root-causing it is a separate task, required before
S4. A one-off `Target crashed` in `g1.client.slow-half-close-webtransport` came from the same 11-run
loop as the net log; no core was kept for it.

## Relay page navigation timeout on Firefox, 2026-12-03

`packages/waffle/tests/network-browser-runner.ts firefox`, relay phase, failed on the PC with
`navigation timed out` in the `list` group, once followed by `Process browser resource closure did
not settle during teardown`. The suite page never said hello, so the relay carried nothing. Running
the relay phase 12 times per version at load average 20 to 55 failed once each on main 93e73ba0 and
on the branch that stops the fixture releasing ports, in the same interleaved pair. Passing runs
took 8 to 35 s. `NetworkDesktopDriver.navigate` fits the foreign page load, the sentinel service
worker registration and the suite page load into one 20 s navigation budget. No cause is confirmed.
Next step: record the time of each of those three steps and see which one stalls.

## WebKit browser teardown did not settle, 2026-12-03

PR 800's CI run 47080528309 (job 144162962324) failed WebKit `canonical-ownership` with `Process
browser resource closure did not settle during teardown`, for both the persistent context and its
browser. The Playwright log shows `gracefully close start` for that MiniBrowser and no `process did
exit` before the run reported, while every other WebKit browser in the run exited about 60 ms after
its close began. The control only creates and removes one OPFS directory in a plain page; it starts
no Waffle runtime, so PR 801 (process-tree labels) is not on its path.

Not reproduced locally: 200 + 200 runs of `canonical-ownership` alone on main and ff89b4bb under load,
300 standalone WebKit persistent-context closes after the same OPFS create and remove (0 stalls,
close p99 2.3 s, max 2.7 s), and the full WebKit control set on main, 33d38dc0 and ff89b4bb. In
Playwright 1.64.1 a second `close()` waits on the same graceful close and never escalates to a
kill, and its forced kill (`killForTests`) is internal. Next step if it recurs: capture the
MiniBrowser, WebKitNetworkProcess and WebKitWebProcess tree (`ps --forest`, `wchan`) when a close
passes its bound.

Recurred on 2026-12-05 in PR 1001's CI run 47512875800 (job 145656449558), WebKit `opfs`,
`OPFS diskfs physical size stays bounded under overwrite and delete churn`, again for a persistent
context and its browser. The PR that adds this paragraph makes the shared teardown
(`stopBrowserResource`) escalate, for every launch through `BrowserRunnerLifecycle` or
`launchTracked`. A launch carries a tag (an environment variable, and a no-op switch for
Chromium, which rewrites both its environ and its command line). Once the launch resolves, the
tracker finds our tagged child that leads its own process group and keeps its PID and start
time; Playwright starts every browser that way and WebKit's network and web processes stay in
the group. Teardown never reads process memory: when a close passes its bound, it reopens the
leader through a pidfd and checks its start time and group from stat, reads the group's other
members from stat, and checks the leader again, since a group ID can be reused only after every
member, leader included, has been reaped. Stat reads run on the thread pool under a 3 s bound,
since a read can block behind a stuck `exec`; a read that does not finish fails teardown
without a signal. It prints the members with `ps --forest` and `wchan` (abandoned after 2 s, so
a stuck `ps` cannot delay the kill), sends SIGKILL through each member's pidfd, and waits up to
5 s for those processes and the group to empty. Exit is read from pidfd readiness, not the stat
state: a process whose main thread exited while another thread runs shows `Z` but is alive. A recovered
hang prints `Process browser resource closure recovered: SIGKILL stopped <PIDs>`. When the
leader is gone but its group still has live processes, they cannot be proven the browser's, so
nothing is signalled and teardown fails. So does a process that outlives SIGKILL, a failed
signal, or a browser whose leader was never recorded, each with the hang as the cause. The
escalation is Linux-only: it relies on procfs and pidfds, and on macOS WebKit's XPC helpers can
sit outside the browser's process group. Elsewhere nothing is recorded and a hung close fails
teardown as before. Next step: when CI prints a captured tree, record here which process was
stuck and in which wait channel.

The same message did reproduce locally once, in `worker-capability-verification-slow-native-close`
on 33d38dc0, with a different and confirmed cause. That control padded `context.close` by sleeping
4.25 s before the real close, inside the driver's 5 s per-resource bound, leaving 0.75 s for
WebKit to exit; WebKit took 0.754 s. Fixed by the PR that adds this entry: the padding now runs
after the real close and covers only the remainder, so the total stays 4.25 s unless WebKit itself
needs longer.

## Network translator download stall, 2026-12-03

`tooling/network-translator.test.ts` timed out at 30 s in run 47081667213 with one of its two
`bun install` processes silent. A loop of the two installs on a hosted runner (run 47089478157)
stalled 2 of 500: one connection to registry.npmjs.org got no reply to its TLS handshake (done
after 64 s), another stopped after 19 KB of the 23 MB tarball (done after 421 s). Both processes
were idle in the kernel. Bun retries a failed download but waits out a 300 s idle timeout first.
Fixed in [PR 821](https://github.com/waffle-computer/kernel/pull/821): the pinned install uses a 10 s
idle timeout unless `BUN_CONFIG_HTTP_IDLE_TIMEOUT` is set, and a test with a loopback registry
that stops sending covers the retry.

## Page-runner unit tests under heavy load, 2026-12-03

Three page-runner unit tests failed once in a full `bun test ./tests/page-runner` run on the PC
at a load average of about 200, and passed 3 of 3 when their two files ran on their own. None
touches the reporter heartbeat.

- `tests/isolated-page-runner.test.ts`, "SIGHUP triggers and completes isolated-page runner
  cleanup during evaluation and dispose": timed out at Bun's 5 s default in hosted CI run
  47978193461 while running two sequential `bun -e` subprocesses importing `playwright` under
  parallel load. Fixed: gave the test an explicit 30 s hang cap and replaced its `Bun.sleep(50)`
  before closing `stdin` in the `dispose` phase with a `SIGHUP_RECEIVED` stdout handshake.
- `tests/page-runner/command-observation.test.ts`, "direct failures identify headers versus body
  and preserve the exact caller rejection": the `body` stage recorded `stage: "headers"` (also hit
  in hosted CI run 47975829610). Cause: a single `headers` promise was created outside the
  `["headers", "body"]` loop, so the `body` iteration resolved `headers.promise` immediately from
  the first iteration and raced a 20 ms sleep against `/execute/sync` headers arriving. Fixed:
  `SafariHost` accepts a per-driver `fetch`, and the test aborts only after the driver enters
  `stage = "body"` and issues the second body `reader.read()` call (zero sleep).
- `tests/page-runner/browser-controls-runner.test.ts`, "a descendant-held stderr pipe cannot block
  final results and outer cleanup": the runner's child exited from `SIGTERM` (143) instead of its
  own exit code 23, so a cleanup bound fired before the child exited under load. Fixed: that bound
  was the outer supervisor's 2 s `WAFFLE_BROWSER_TIMEOUT`, a hang guard that now sits inside the
  child limit. At a 5% CPU quota it failed 3 of 3 runs before and passes 3 of 3 after.
- The same file, "leading prepared flags keep each engine report and sidecars separate", hit Bun's
  5 s default timeout, the same class as "Subprocess tests under Bun's 5 s default" above. Fixed
  there.

## GPU completions terminal decision, 2026-12-04

`tests/page-runner/gpu-async-controls-runner.ts --ci chromium webkit` failed on PR 887 head
395aff35, run 47312742410, with `Wrong negative C assertion: --malformed-map`. The same
mismatch hit `--corrupt-range` in run 45003278103. Both controls expect the compiled guest to
read the service's closed reply and fail at `completion-correlation`.

Cause: the guest's `runtime_gpu.completions` drained the reply ring, found it empty, then
checked the **command** ring's terminal word and returned `EPIPE`. On a protocol error the
service terminates the command ring first, then publishes the closed reply, then terminates
the reply ring. When the service ran between the guest's empty drain and that check, the
guest returned `EPIPE` before the closed reply, so the C fixture failed at stage
`completions`. The fix takes the terminal decision from the reply ring alone:
`RecordRing.readInto` reads the head and terminal reason in one atomic snapshot and reports
terminal only after every committed reply has drained. Two deterministic tests in
`tests/gpu-integration.test.ts` fail on main and pass with the fix.


## Package job hangs in `inherited-fd-review.test.ts`, 2026-12-04

Since PR 872 (12:33Z) the core job's `bun run test --parallel=2` step hung about twice in
roughly 32 completed runs, until the 35-minute job timeout. Run 47339409556 (386c727b) and
run 47343448441 (PR 921 head d3aa994e) stopped after 17 and 24 of the file's 26 results; the
worker had run the same files before it in both. Each stop came right after a passing test,
before the next test's first blocking `spawn` through the threaded owner harness
(`tests/owner-harness.ts`, `thread: true`). That spawn parks the test thread in an untimed
`atomicsWait` until the owner thread answers on the lane, and Bun's per-test timeout cannot
interrupt a synchronous wait. PR 921 did not cause it: 386c727b predates it.

What this PR adds, as diagnostics rather than a fix:

- The threaded owner harness has a watchdog thread. A lane request that stays PENDING or
  CLAIMED for 60 s fails the spawn with EIO, and the harness's `dispose` throws a record:
  the phase (PENDING: the owner never claimed it; CLAIMED: it is stuck serving it), how many
  images it registered, how many requests reached its image ports, uncaught owner errors, and
  whether its thread still answers a probe. The owner thread also faults the harness on an
  escaped error or a `fault` message, as the page does in production.
- CI runs the package tests through `tooling/test-stall/reporter.ts`. When no test starts or
  ends for 300 s it prints the files in flight per test process and every thread's state and
  native stack, then fails the step. Its supervisor runs `bun test` as an owned command and
  retires everything the run started, including after a signal or the reporter's SIGKILL.
- The watchdog's verdict and the owner's completion exclude each other: it cancels the exact
  request with a compare-and-swap after its probe, and `OwnerLaneView.complete` publishes only
  from the exact claimed word, so a spawn that finished is never reported as hung.

Ruled out so far:

- PR 932's change touched only `SpawnReceipts`, which a blocking spawn does not wait on.
- A lost wakeup: the owner completes the lane before it increments and notifies the wake word.
- A message posted on the image port while the port is still in transit to a fresh owner
  Worker, with the sender then blocked: 1,000 rounds idle and 6,000 rounds on two cores with
  CPU and disk load, no loss.
- No local reproduction: the full suite at `--parallel=2` (also pinned to two cores), the file
  alone 2,600 times and 3,900 times on one loaded core. With the watchdog in place: six full
  suites through the stall reporter on four pinned cores at `--parallel=2`, with the chromium
  storage matrix and disk churn competing on the same cores, and the hung CI worker's exact
  128-file sequence ten times in one isolated worker on three loaded cores. No hang, and the
  watchdog never fired on a spawn that was making progress.
- The owner thread cannot fault a blocked guest in the harness on its own: before this PR, an
  owner error or `fault` message went to the page, which shares the blocked thread. That gap
  now closes (see above), so a hang that recurs with an owner error fails at once with EIO.

Still open: the cause. Next time CI hangs, the failure carries the watchdog record or the
stall report; start there. A PENDING record with no request delivered and a live owner points
at MessagePort delivery to a freshly started owner Worker; CLAIMED points inside
`serveSpawn`; a dead owner points at the Worker itself. A lane that went DONE never trips the
watchdog: if the client missed its wake, the stall reporter fires instead, with the test file
in flight and its main thread in a futex wait.

## Native compute control read zeros, 2026-12-05

PR 994 at 28098842 (run 47499783050, job 145610968278), "Browser and libc",
`tests/gpu-native-browser-runner.ts chromium`: the `compute` suite's `auto` control on
SwiftShader failed with `Shader pattern mismatch for auto: 0,0,0,0,…`. No validation error and
no call exception were reported. PR 994 only changes a workspace takeover test. No earlier
occurrence appears in the failed browser jobs since 2026-11-06.

Cause: the native-control fixtures published each record with `LogicalAppend` and called
`GpuConnection.slice()` once per append step. They returned as soon as the append reported
`done`, which means the bytes were in the ring, not that they had been replayed. A slice stops
at its 4 ms budget, so on a loaded runner the last records (here `queue.submit`) were still
unread when the trusted readback submitted its copy, which read the zeroed buffer.
`bundle-query-fixture.ts` and `async-native.ts` waited for `replay.busy` to clear, which is
also false between unread records. Only `core-fixture.ts` waited for a slice that stopped for
a reason other than its budget.

Fixed by the PR that adds this entry: the five fixtures share `publishReplayed`
(`tests/fixtures/gpu/publish.ts`), which returns only once the ring is drained: a slice that
read nothing, with no call in progress. A slice also ends after a surface present and at a
suspended call, so neither counts as drained. The helper keeps slicing until a suspended
acquire resumes, picks up records appended meanwhile (including from the present callback),
and fails at its bound if a call never resumes, unless the caller asks to stop at the
suspension. `tests/gpu-fixture-publish.test.ts` covers the budget, present and suspension
cases with a one-step slice budget. The same cause produced a second symptom under load:
`GpuProtocolError: Result handle is occupied` in the `auto` control, when the harness rebinds bind group layout 6 before the
release record for it was replayed.

Reproduced with four copies of `bun tests/gpu-native-browser-runner.ts chromium` run under
`taskset -c 4,5`, next to WebKit suites on four other cores: main failed 2 of
120 runs (`indirect` read zeros once, `Result handle is occupied` once). With the fix, 200 of
200 runs under the same load passed.

## Link runner WebKit page hang, 2026-12-05

PR 994 at 28098842 (run 47499783050, job 145610968278), "Browser and libc",
`tests/link-browser-runner.ts webkit`: the page logged
`{"webkitPage":"link","event":"failure","phase":"signal shutdown"}`, then
`evaluate: Target page, context or browser has been closed` at `link-browser-runner.ts:59`.
The task started at 08:44:36.70 and the browser began its graceful close at 08:54:36.44, the
browser supervisor's default 600 s deadline (`WAFFLE_BROWSER_TIMEOUT`). The supervisor sent
SIGTERM, the runner closed its own page, and the evaluate failed. No GitHub signal and no GPU
failure were involved: `scripts/test-browser.ts` collects sibling failures without aborting
the batch. Run 44729859695 (job 136266989067, 2026-11-20) shows the same 10-minute stop.

Cause: the link fixtures' compiler-observer controls awaited
`WebAssembly.compile(<empty module>)` (and `compileStreaming` in the relay worker) inside a
fresh Worker, only to prove the patched function counted the call. On Playwright's WebKit 2370
that promise sometimes never settles. With four CPU cores shared with the WebKit storage and
guest-watch runners, the link runner hung in 5 of about 750 runs.
Page and worker step logs placed all three instrumented hangs after the second member worker
logged `launch` and before it logged `compiled`. A standalone page with no Waffle code
reproduced it: awaited compiles in a fresh Worker never settled in 27 of 15,000 rounds, while
synchronous `new WebAssembly.Module` (3,000 rounds) and a compile started without awaiting
it, followed by a timer and a fetch (6,000 rounds), never hung. Production compiles happen on the page and hand modules to workers, so only the fixtures used
this path.

Fixed by the PR that adds this entry. The controls still call the patched functions, so the
counts still prove the observer is armed, but they no longer wait on the engine's promise.
Under the same contention, 800 of 800 link runs passed after the change.
The same PR makes the next hang of this kind name itself. The supervisor prints
`Browser supervisor sent SIGTERM after <ms> ms because <reason>`, with the deadline, the
launcher's exit or a received signal as the reason. The WebKit page observer keeps the
phase the page was in and reports the shutdown reason separately. The link runner prints the
last page step it saw.

## Process recycling quiet nested start failure, Firefox, 2026-12-05

Main at ffc04432, run 47479488360 (job 145546776245), "Browser and libc":
`tests/process-recycling-browser-runner.ts firefox` failed
`startup diagnostic: quiet nested (terminal)` with
`expected exactly one full host diagnostic: Error: quiet lazy loader rejected; ProcessError: process incarnation was collected`
(`tests/start-failure-quiet-browser.ts:241`). It was the only failed runner in that run.
The other `fail …` lines in the log come from negative controls that passed, and main
passed at 30b6548e and 019865bf. It shares no cause with the two failures above: it is not a
deadline, and no GPU fixture is involved. No earlier occurrence appears in the failed
browser jobs since 2026-11-06.

Lead: in the `nested` stage the shell-like parent collects the failing grandchild. A late
host-side path then reports the expected `SRCH process incarnation was collected` as a second
host diagnostic instead of treating the collected incarnation as benign, as
`browser/worker.ts` does for a delayed Worker. Not fixed yet. Next step: loop
`bun tests/process-recycling-browser-runner.ts firefox` filtered to the quiet startup cases
under CPU contention, and record which path raised the second diagnostic.
## Native relay start with every released UDP port taken, 2026-12-05

`packages/waffle/tests/network-relay-runner.test.ts`, "the native relay starts when every released
UDP port is taken, and frees its socket", timed out at Bun's 5,000 ms default during a full
`bun run test` on a host whose load average had been near 170 minutes earlier. Bun then printed
`killed 1 dangling process`, and the relay never logged its `webtransport-endpoint` serving line.

Fixed. The relay runs in the test's own process, so its only child during start was the `openssl
req` that `createCertificate` spawned for each rotating certificate; that child was still alive
at the timeout. The certificate is now made in process: WebCrypto generates and signs with the
P-256 key, and `webtransport-certificate.ts` encodes the X.509v3 certificate as DER, about 0.2 ms
each. QUIC's certificate parser refuses a version 3 certificate with no extensions block, so the
certificate carries `basicConstraints` (not a CA). The relay no longer needs OpenSSL or
`WAFFLE_RELAY_TMPDIR` at runtime.

The flake did not reproduce on main: 3 instrumented full suites passed, with `openssl` exiting in
4 to 6 ms, and the file passed under `stress-ng --cpu 56` and `--cpu 112`. The new check in
`packages/waffle-relay/tests/webtransport-certificate.test.ts` creates a certificate with `PATH`
naming only an empty directory; on main it fails with `Executable not found in $PATH: "openssl"`.

Superseded by the native relay cutover: the TypeScript server, its certificate code and that test
are deleted. The relay tests now run the Rust server binary, which also makes its certificate in
memory, and the test files build that binary once before their tests start.

## Network growth `buffer` control under a 2 GiB memory limit, 2026-12-05

Status: Approved. Known bug, not fixed yet.

`packages/waffle/tests/network-growth.test.ts`, "buffer all 136 slabs preserve fragmented full
queues and reuse", fails whenever the test process tree is limited to 2 GiB with no swap, and
passes with 8 GiB and in an unlimited full `bun run test`. The control grows to 8,730 pages (about
546 MiB of guest memory) and needs more than 2 GiB in total.

```sh
cd packages/waffle
systemd-run --user --scope -p MemoryMax=2G -p MemorySwapMax=0 -p OOMPolicy=kill \
  bun test tests/network-growth.test.ts -t "buffer all 136"
```

With this command the kernel kills the whole scope and the command exits 137. When the 2 GiB
limit applied to a job tree around the test, the owned child alone was killed instead: it exited
137 after 4 to 14 s and the cgroup recorded `oom_kill 1`, in 11 of 11 runs, 10 of them together
with `network-relay-runner.test.ts` and 1 alone, so it is not a test order effect. Without
`OOMPolicy=kill` the run either lost the whole scope or stalled under reclaim until killed. With
`MemoryMax=8G` the test passes.

Suspected cause, not yet measured: in the `buffer` form the guest memory is a plain
`ArrayBuffer` that each of the 136 growths replaces with a larger copy. The old and new buffers
coexist at every step, and the replaced buffers wait for collection, so the control's peak resident
memory can be several times its final 546 MiB.

Next step: measure the control's peak RSS per growth, for example by sampling `process.memoryUsage()`
in `tooling/network-growth.ts` after each slab. If replaced buffers dominate, release them during
the trace or run the control with a stated memory budget; otherwise document the memory the file
needs. The test's assertions stay.

## Browser supervisor deadline fixture misses its ready marker, 2026-12-05

Status: Approved. Known bug, not fixed yet.

`packages/waffle/tests/browser-command.test.ts`, "browser containment retires detached children
after deadline", fails with `no process id in <root>/ready` when the suite fixture starts slowly,
as under CI load. It reproduces on main.

The race: the deadline mode sets `WAFFLE_BROWSER_TIMEOUT=100`. The supervisor's deadline runs from
its spawn of the suite, and the suite is a cold Bun start that must spawn its detached browser and
write its ready marker first. When that startup takes longer than 100 ms, the supervisor stops the
suite before the marker exists, and the test fails after 5 s waiting for it.

To reproduce, make two preload files. The first delays only the suite fixture:

```ts
// slow.ts
if (process.argv[1]?.endsWith("/suite.ts"))
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
```

The second passes the first to every child Bun process:

```ts
// env.ts
process.env.BUN_OPTIONS = "--preload /absolute/path/to/slow.ts";
```

Then, from `packages/waffle`:

```sh
bun test --preload ./env.ts tests/browser-command.test.ts -t "after deadline"
```

With the delay the test failed 3 of 3 runs on main; without it, it passes.

Fix direction: give the deadline mode a timeout with a startup margin, about 2 s like the
subprocess hang caps, named as a constant with its reason, instead of 100 ms that races startup.
The test keeps asserting the deadline outcome: the supervisor exits non-zero, the detached browser
is gone and the scratch directories are removed.

## Replacement fixture timeout hangs the whole run, 2026-12-05

`packages/waffle/tests/process-replacement.test.ts`, test `cancel-before-adapter settles an exact
earlier acquisition without waiting for its row to be consumed`. In a local `bun run test` with
four other suites on the machine, the test hit Bun's 5 s per-test timeout, and the run then hung
with no further output until it was stopped. The test passed when run alone.

Why the run hung (confirmed and fixed): Bun abandons a timed-out test body and never runs its
`finally`. The fixture swaps `globalThis.Worker` for a fake and starts the real process-owner
Worker, and only its `close()` restored them. After a timeout, every later fixture captured the
fake as its "original" constructor and built its owner from it. The fixture's first `spawn` is the
blocking one: it parks the test thread in an untimed `atomicsWait` until the owner answers, and
Bun's timeout cannot interrupt that. The live owner Worker also kept the process alive. Running the
test with `--timeout 300` on main reproduces it: the run hangs until killed. The fixture and the
`setTimeout` spy of the unwind-timer tests now register their teardown, and an `afterEach`
terminates the owner Worker, closes the ports and restores `Worker` and `setTimeout` for anything
the test left behind. A pair of tests abandons a fixture and a spy on purpose and checks that the
next test starts from the real globals.

Why it was slow (fixed): the fake guest Worker never reported exit, so each physical stop waited
the full 1 s guest-unwind cap (`STOP_UNWIND_MS`). 33 of the file's 78 tests paid it, often next to
a 2 s `until` cap, and the file took 34.6 s idle. A real guest captures its outcome word when it
claims its bootstrap, polls it, and posts its exit once the stop has published an outcome (normally
SIGKILL). The fixture's fake guest now does the same: it captures the word when it claims its
bootstrap, and it reports from its own task only when the stop published an outcome. A fake that
never claimed its bootstrap holds no word and never reports, so a direct stop can still retire it
without joining its filesystem sections; a test covers that. A test checks both cases, so a lost publication fails it. Seven tests opt out with
`unwinds: false` and keep covering the bounded wait: the five `stopTimed` tests and the two
fenced-stop tests for never-reported successors. The "never reports exit" test now holds the unwind
timer and expires it itself instead of measuring elapsed time. The file takes about 4 s idle.

What the load runs proved: the whole file, before and after the fix interleaved on the same cores
(four lanes of two pinned cores, each shared with four `stress-ng` workers). Before: 100 of 100
passed, 38.5 s average, 43 s at most. After: 100 of 100 passed, 8.4 s average, 10 s at most. In one
heavier pass (six `stress-ng` workers per two cores, the fixed file on slower cores, about 21×
slower), one fixed-file run timed out in a different test, `dispose during terminal handoff`, at
5.7 s. The run still finished and reported it instead of hanging.

Still unknown: why the original test hit its 5 s timeout. It never reproduced, and its log was not
kept. The test alone on one core shared with four `stress-ng` workers passed 3 of 3, an expired 2 s
`until` cap fails cleanly at about 1 s, and both 100-run loads passed. The removed 1 s waits made a
timeout under load plausible, but that is not proven.

Other test files and shared fixtures under `packages/waffle/tests/` swapped `globalThis.Worker`
the same way and restored it only in `finally`. `tests/helpers/global-worker.ts` now owns the
captured real `Worker` descriptor, a stack of active swaps and abandonment cleanups for real
Workers, ports and spies; `tests/helpers/test-worker.ts` exports `useGlobalWorkerRestore()` so each
test file registers its own `afterEach` drain without a load-time helper hook. Every in-process
test file and shared fixture now swaps through that helper (including `process-replacement.test.ts`),
and `tests/global-worker-restore.test.ts` covers abandonment, nested and out-of-order swaps,
`defineProperty` restores and an AST guard against direct `globalThis.Worker` mutations or missing
restore hooks.

## Firefox queue-anchors exit never proven, 2026-12-05

Status: Fixed.

`packages/waffle/tests/running-member-reuse-browser-runner.ts chromium firefox` failed with
`queue-anchors 1: 1 exits never proven` in the "Browser and libc" job of run 47523863090
(job 145688098325) on PR 1006. Firefox proved 5 of 6 exits; the sixth ran into the 10 s cap with
its thread stopped and the exit not counted as unprovable.

Cause: the member's worker reported its Web Lock client id on its private port and started guest
code at once. Firefox routes a transferred port through its parent process, while the worker's
own `postMessage` goes straight to the page, so the report can arrive after the page has
terminated the worker and released the incarnation, which closes the port and drops it. Pinned to
2 cores with 4 busy loops, the report arrived after the worker's "running" message in 113 of 200
Firefox runs (up to 51 ms later) and 0 of 200 Chromium runs. Without the id the owner counts every
client's queued requests on the anchors, so the attacker that queues on both and stays kept the
exit unproven.

Fix: the owner acknowledges the report on the port, and `holdMemberLifetime` waits for that before
any guest code. That covers every member that reached guest code; a member stopped before the
owner read its id never ran guest code, and its exit can still wait on another client's queued
anchor requests, which only withholds its pages longer. The `queue-anchors` case now queues before the worker starts, so the page never
yields between "running" and the stop. With that case and main's `group/` code, Firefox failed 50
of 60 runs under the same load, each with no client id at the stop; with the fix 0 of 120 Firefox
and 0 of 120 Chromium runs failed. Two unit cases in `tests/memory-group-exit-lock.test.ts` fail
on the old code and pass with the fix.

## Fork libc browser hang from `confirmDirectoryProcess` pending leak, 2026-12-08

Status: Fixed.

PR 1115 at `8d1e8f20` (run 47983314889, job 147197706857), "Browser (WebKit, reporter and libc)":
`packages/waffle/tests/fork-libc-browser-runner.ts` passed all 9 cases on Firefox and all 9 cases on
WebKit, completed cases 1–4 on Chromium (`libc-fork-s2q-O0`, `O2`, `Oz-lto`, `O0-opt`), and then
hung silently on case 5 (`libc-fork-s2q-O2-opt.wasm`) for 9m 41s past its 60 s `deadlineMs` until
`runOwned` terminated the runner at the 600 s cap (exit 143). `dmesg` recorded no segfaults, OOMs,
or killed processes. With phase diagnostics enabled, the same hang reproduced locally on Firefox
(`libc-fork-s2q-Oz-lto-opt.wasm` and `libc-fork-s2q-O0-opt.wasm`, 2 of 80 four-way parallel runs
pinned to two cores): `Command.runInRoot` remained stuck in `join` with `startStates: []`,
`workerMemory: []`, `retired: true`, and `group 2` stuck at `pending: 1` after every child row had
been collected.

Root cause (fixed in [PR 1119](https://github.com/waffle-computer/kernel/pull/1119)):

- `confirmDirectoryProcess` (`packages/waffle/proc/directory.ts`) stored `state.confirmed = 1`
  (`cells[71]`) before calling `controlCas(state.jobConfirmed, 0, 0, 1)` (`cells[72]`). Because
  `TaggedCells.compareExchange` re-checks row validity after the hardware CAS, a parent Worker
  spinning in `waitpid()` -> `collectDirectoryProcess` could observe both cells equal to `1` and
  collect the child row before that post-CAS check ran. `controlCas` then threw `ESRCH`, skipping
  `releaseJobPending(state)` (`group.pending -= 1`), `retireOrphans`, and `wakeDirectory`; callers
  such as `WorkerBroker.admitPresetOutcome` treated `isCollectedProcess` as benign, permanently
  leaking `group.pending` by `+1`.
- Fix: `confirmDirectoryProcess` now transitions `state.jobConfirmed` and calls
  `releaseJobPending(state)` via linearizing `controlCasCommitted` while `state.confirmed` is still
  `0` (so no parent can collect the row before `group.pending` decrements), then publishes
  `state.confirmed = 1` via `controlCasCommitted` (guarded against concurrent `collectDirectoryJob`
  collection) so `retireOrphans` and `wakeDirectory` always run. Three deterministic unit tests in
  `packages/waffle/tests/directory-job-join.test.ts` cover concurrent process collection, concurrent
  job collection, and idempotent repeat confirmation.

Related pre-existing bugs fixed during the same audit in [PR 1118](https://github.com/waffle-computer/kernel/pull/1118):

- `Command.spawn()` (`browser/run-command.ts` + `proc/worker-client.ts`) now propagates
  `this.stopped` into `spawnAsync()`, cancelling unclaimed or queued spawns on `deadlineMs`/`kill()`
  while waiting for already-claimed spawns to commit before stopping their leaders.
- `finishOwned()`'s `attempt()` (`browser/worker.ts`) now collects `ExecutionUnwind` during
  post-execution cleanup instead of aborting resource release and completion publication, and
  `browser/preview1-worker.ts` forwards uncaught bootstrap rejections to `worker.onerror`.
- `tooling/test-wasi-libc.ts` serializes one `rustc --version` check before `runBounded` so
  concurrent `rustc` fixture compiles cannot race `rustup` toolchain auto-install on cold runners.

Added diagnostics in `tests/libc-fixture-browser.ts` and `tests/fork-libc-browser-runner.ts`:
`runLibcFixture` records its active phase (`create-runtime`, `write-file`, `run`, `dispose`,
`done`) and exposes a `startStates()`/`workerMemory()` snapshot helper, and
`fork-libc-browser-runner.ts` captures page/console errors and bounds each case at 120 s (twice
`deadlineMs`), reporting the last recorded phase and snapshot if a stall recurs.
