# Thread fixture cutover

Status: Approved, ready. The default launcher now runs threaded modules with every import the
main thread has, so modules linked against the Waffle threads sysroot with
`waffle-command-cwd.o` can run as thread fixtures. Those modules import `runtime_proc.cwd`,
`runtime_proc.signal`, `runtime_proc.signal_mask`, and for Rust std also `runtime_fs.getcwd`.
The cutover needs a CI job that produces the Rust sysroot fixture bundle, which no job builds
yet.

Two fixtures exist only because the deleted thread route served only Preview 1 and
`wasi.thread-spawn`. Both are deleted, not kept beside their replacements.

## Rust: bundled-libc `threads.wasm` to `threads-waffle.wasm`

`packages/waffle/scripts/build-rust-sysroot-fixtures.ts` already builds `threads-waffle.wasm`
from `tests/fixtures/threads.rs` against the pinned threads sysroot. It does this
reproducibly, with a receipt and an exact import check.

Delete:

- `packages/waffle/scripts/build-thread-fixture.ts`, `scripts/threads-fixture-producer.test.ts`
  and `tests/threads-fixture-producer.test.ts`.
- `.github/workflows/threads-fixture.yml` and its `threads-fixture-*` artifact upload.
- In `.github/workflows/ci.yml`:
  - the steps "Build and verify the Rust threads fixture", "Build the real Rust threads fixture
    twice and verify receipts and tamper failures" and "Verify the Rust threads fixture without
    a compiler";
  - every `THREAD_FIXTURE_DIR` / `THREAD_FIXTURE_EXPORT_DIR` (`$RUNNER_TEMP/threads-fixture`);
  - the `build-thread-fixture.ts`, `threads-fixture-producer.test.ts` and `threads-fixture.yml`
    path-filter entries in the `relay` and `browser` groups.
- The matching entries in `tooling/ci-paths.test.ts`.
- The `waffle-rust-thread-fixture` route in `tools/wasi-command-startup-inventory.ts`.

Migrate to `threads-waffle.wasm`, verified with `verifiedRustSysrootFixtures`, these consumers of
`THREAD_FIXTURE_DIR` / `threads.wasm`:

- `tests/threads-runtime.test.ts`, `threads-runtime-browser.ts` and
  `threads-runtime-browser-runner.ts`;
- `threads-runtime-safari-packet.ts`, `threads-runtime-safari-runner.ts` and its test;
- `threads-browser-page.ts`, `threads-browser-runner.ts` and its test;
- `threads-guest-rust-runner.ts` and its test, and `threads-safari-runner.ts`;
- `tests/page-runner/threads-runtime-{browser.test,native,suite,suite.test}.ts`.

The "Restore/Cache Rust threads toolchain for browser fixtures" caches stay. `threads-waffle.wasm`
needs the same `wasm32-wasip1-threads` Rust target.

## C: `c-threads.wasm` control to `c-threads-cwd.wasm`

`build-c-thread-fixture.ts` links both from one source and receipt. `c-threads-cwd.wasm` adds
the sysroot's `waffle-command-cwd.o` and has its own exact import list. Today it is only a link
probe.

Delete the control:

- `C_THREAD_FIXTURE_WASM`, `C_THREAD_FIXTURE_IMPORTS` and the control half of the receipt.
- The `waffle-c-thread-fixture` standalone route, so `waffle-c-thread-cwd-probe` becomes the C
  fixture's only route, and the `startupLinkedSibling` field if no other route uses it.

Then point `tests/c-threads-runtime-browser.ts` (with its pinned artifact and receipt digests),
`c-threads-runtime-browser-runner.ts`, `c-threads-packet.ts`, `c-threads-safari-runner.ts` and
the CI step "Run the C pthread fixture in Chromium" at the startup-linked artifact.

The doc comments on `C_THREAD_CWD_PROBE_WASM` in `build-c-thread-fixture.ts` and on
`threadsFixture` in `build-rust-sysroot-fixtures.ts` still describe the deleted thread route.
Each builder's hash is part of the receipt its runners pin, so rewrite those comments in this
cutover, together with the new receipt digests.

## Proofs the replacement route still owes

- The working directory seen from a spawned thread, including after the process renames it,
  through the linked fixtures. `tests/thread-siblings.test.ts` checks it on the libc's own
  imports (`runtime_fs.chdir`, `getcwd` and an `AT_FDCWD` open).
- A child that inherits an attenuated preopen.
- The reserved-operand checks on the thread route's cwd and descriptor imports.

The stdout-only launch in `tests/wasi-libc.test.ts` already shows a process with no preopen
being denied.

## Exit proof of a thread killed at its start on iOS

`WorkerImage.terminate` waits up to its stop-unwind bound (1 s) for a just-posted Worker to report
its lifetime locks before ending it, since a Worker ended before it reports cannot prove its exit.
A thread killed before that report, on a slow first Worker start such as an iPhone's cold
compile, still leaves its process's shared backing in debt at its full declared maximum. Run the
`kill-start` case on the iPhone simulator with the cut-over fixtures, measure the time from the
start post to the report, and either show it fits the bound or wait without a bound for an image
whose permit was never granted: its Worker runs no guest code and ends by itself.
