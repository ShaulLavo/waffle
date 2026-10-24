# Mixed component endurance cell

This test repeats shipped pressure, range, persistence and cancellation contracts
in one dedicated Chromium worker. It is a 60-second component window, not W9
qualification. Full W9 also requires aggregate growth admission, above-RAM data,
search churn, compaction, recovery and a 30-60 minute campaign.

## Fixed workload

`tests/endurance-r42-contract.ts` defines 24 cycles at 2500 ms each. Each cycle
writes a deterministic 4096-byte file through the production filesystem service,
then holds either `persist` or `flush` before forwarding to production OPFS.
The test does not simulate native completion or copy batches at that boundary.

The direct client writes 4096 bytes, admits a checkpoint, then replaces the file
with 8192 bytes. A direct append and host growth must return EAGAIN without changing
bytes or stat. A blocking service append occupies the only waiter, then cancellation
must return ECANCELED and release that waiter. None of those rejected writes may
appear after storage resumes.

Two checkpoints retain their immutable reservations while storage is held. A third
must reject EAGAIN. Cancelling the first observer must not free its underlying
operation, copy bytes or metadata. Each held sample requires two pending operations and 24576 reserved copy bytes.
A held persist leaves one queued and one in flight. A held flush permits both
checkpoints in flight because persistence does not wait for a sibling flush.

One immutable native payload retention preserves the old 4096-byte revision while
replacement commits. Native reads compare the old bytes both during the hold and
after replacement. New-version ranges, clipped EOF, pre-aborted range reasons and
a public workspace range use the shipped APIs. A metadata checkpoint after release
must reclaim the old retention's bytes, metadata and deletion debt.

Every cycle records held and idle counters. Idle requires zero checkpoint copies,
checkpoint metadata, operations, oldest age, dirty capture, waiters, service reader
leases, tickets, operations, pinned bytes and result bytes. OPFS handles stay below
the adapter's reported limit. A successful final close must release all OPFS handles
and the native Web Lock. Reopen verifies the last pattern and records its generation.
The test deletes its unique workspace and joins the original worker's close event.

## Limits

The dirty ledger ceiling is 106496 bytes. Checkpoints allow 32768 copy bytes,
262144 metadata units and two operations. The dirty metadata ceiling is 1048576
units, with one waiter. These are component accounting units. They do not measure
JavaScript heap allocation, total browser memory or allocation turnover.

The startup root budget does not cover whole-runtime growth at the pinned base.
This test reports `aggregateEnforced: false` and `fullW9: false`. It does not change
production limits or policy. The small file does not prove above-RAM range reads,
physical read amplification, native failed-close behavior or power-loss durability.
SAFE, all-browser acceptance and consumer acceptance remain separate.

## Runner and evidence

Run the self-check before the single registered native window:

```sh
bun test tests/endurance-r42.test.ts
ENDURANCE_R42_REPORT=/work/reports/window-r42.jsonl \
STORAGE_SCRATCH_ROOT=/work/tmp \
bun tests/endurance-r42-browser-runner.ts
```

Use the execution host's canonical queue for browser work. The evidence file must
not already exist. The runner streams samples and losses before final success,
stops at the first failure, and never retries a window. Its deadline is 120 seconds.
`BrowserRunnerLifecycle` owns the server, browser and profile scratch. The worker
owns retained payloads, held gates, requests, service drain and native storage.

The self-check uses controlled native handles, not a browser certification. Its
negative controls reject missing counters, copy or metadata leaks and over-budget
samples. Its clock control verifies the fixed 60-second schedule without waiting.
A failed cycle leaves a failed event and does not start later cycles.

Existing accepted pressure, OPFS range and shutdown campaigns are unchanged.
See [dirty admission](dirty-admission.md), [checkpoint pressure](checkpoint-pressure.md),
[OPFS ranges](opfs-ranges.md) and [storage lifecycle](storage.md).

## Failure-path teardown controls

The R46 controls use the same service, client, backend and OPFS adapter with controlled
native handles. They inject a rejected workspace-close response and native write or
flush failure. Cleanup attempts independent releases even after rejection. It joins
service work and the backend's admitted work before closing physical storage. Backend
close rejection does not skip the separately owned storage close.

A rejected service drain is not proof of settlement. In that case physical storage and
the workspace remain for the outer worker/browser termination fence. Workspace removal
requires confirmed closure of every original and reopened storage owner. Failed close
or deletion never produces a successful cleanup receipt. Single failures keep their
identity; multiple failures retain the original cause and cleanup reasons, including
in the worker's error report. Repeated cell close observes the same complete teardown.

These are bounded mechanical failure-path controls, not a new native endurance window.
The original workload, measurements, thresholds and qualification limits are unchanged.
