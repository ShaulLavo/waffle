# Run the Runtime thread fixture

Each case installs one threaded program in the page's single `createRuntime()` instance and
runs it with `runtime.spawn`, the default launcher every program uses. The Rust cases run
`threads-waffle.wasm`, a `std::thread` program linked against the pinned Waffle threads
sysroot's startup objects, so its threads resolve paths through their process's working
directory. The other cases are generated Wasm modules.

Prepare the package normally, then build the Rust sysroot fixture bundle once, outside Git, for
all browser consumers:

```sh
bun install --frozen-lockfile
bun run prepare:package
WASI_SDK_PATH=/absolute/wasi-sdk-34.0 \
  bun packages/waffle/scripts/build-rust-sysroot-fixtures.ts /absolute/fixture
THREAD_FIXTURE_DIR=/absolute/fixture PROCESS_SCRATCH_ROOT=/absolute/scratch \
  bun packages/waffle/tests/threads-runtime-browser-runner.ts chromium firefox webkit
```

The producer requires its pinned Rust toolchain with the `wasm32-wasip1` and
`wasm32-wasip1-threads` targets, and wasi-sdk 34 to install the pinned sysroots. Consumers
verify the bundle's receipt and artifacts without invoking a compiler. Engine arguments alone
run the full Playwright corpus. Repeat `--case NAME` to select specific cases. Each case gets a
fresh document with COOP and COEP for shared memory and real Workers.

Every case checks the exact output and exit, that each thread ran as its own image of the
process on its own Worker, and that all those Workers stopped. The process's one shared memory
must pass its images fence and reach awaiting-collection with no alias left. Stock cases also
check the shared memory's initial 17 pages, source maximum of 16,384 pages and actual maximum
of 512 pages, a 33,554,432-byte backing. Afterwards the runtime's filesystem must still serve
reads and writes. These checks establish that the backing retired, not that the engine
reclaimed its pages yet.

The Rust and C `pair` cases use the same handshake. One thread enters `/before`. The other
reads `note` there, writes `R` to stderr and waits on stdin. The page moves the directory to
`/after`, puts a different file at the old path and replies with `G`. The waiting thread checks
its cwd, reads the original file again and renames it. The page checks both files.

The second C thread calls both processor-count queries in `sysconf` and reads the kernel
release with `uname`. The runner checks the CPU rows in `/proc/cpuinfo` and `/proc/stat` against
the host's available CPU count, then supplies that count and `/proc/sys/kernel/osrelease` to the
guest for comparison.

The C pair also drops file creation and inherited write access from the root preopen. A thread
uses `posix_spawn` to start a child that can still read the moved file but cannot create a file
through either the preopen or the cwd. The runner checks both processes' backing retirement.

```sh
WASI_SDK_PATH=/absolute/wasi-sdk-34.0 \
  bun packages/waffle/scripts/build-c-thread-fixture.ts /absolute/c-fixture
C_THREAD_FIXTURE_DIR=/absolute/c-fixture PROCESS_SCRATCH_ROOT=/absolute/scratch \
  bun packages/waffle/tests/c-threads-runtime-browser-runner.ts --case pair chromium firefox webkit
```

In browsers, `kill-start` records `lifetimeReportMs` on the page clock, from posting the thread
bootstrap to receiving its lifetime lock report. The test requires the report and a retired
backing. It sets no latency threshold.

## Run native Safari separately

The iOS entry uses the maintained page-runner host and Safari driver. It requires macOS and
an exact simulator UUID, validates iOS Simulator capabilities, and runs the original nine cases
listed below. The desktop Safari runner uses that same nine-case inventory.
It owns the session, loopback server, fresh documents and scratch cleanup. Reserve the native
host using its existing coordination workflow before execution.

```sh
IOS_UDID=<exact-simulator-uuid> THREAD_FIXTURE_DIR=/absolute/fixture \
PROCESS_SCRATCH_ROOT=/absolute/scratch \
  bun packages/waffle/tests/threads-runtime-browser-runner.ts ios-safari \
  --result /absolute/ios-result.json
```

For a compiler-free native handoff, prepare one packet from the current checkout and verified
producer receipt:

```sh
THREAD_FIXTURE_DIR=/absolute/fixture \
  bun packages/waffle/tests/threads-runtime-browser-runner.ts --prepare /absolute/packet
```

The packet records the checkout commit, entry-source hashes, verified producer artifact and
receipt hashes, and complete generated asset hashes. Both runners bind that identity when
bundled and validate packet bytes before starting native resources. No historical production
commit or fixture digest is hardcoded in source. Preparation requires production source to match
current HEAD and checks source consistency again after bundling. The source hashes describe the
actual entries, including local harness edits if preparation precedes their commit.

Transfer the packet to the reserved Mac. Run iOS Simulator Safari with the existing host:

```sh
IOS_UDID=<exact-simulator-uuid> PROCESS_SCRATCH_ROOT=/absolute/scratch \
  bun /absolute/packet/ios-runner.mjs /absolute/packet --result /absolute/ios-result.json
```

Actual desktop Safari retains its distinct capability check and existing driver lifecycle. The
page server port `0` picks a free one:

```sh
bun /absolute/packet/runner.mjs /absolute/packet \
  http://127.0.0.1:19438 0 /absolute/desktop-results
```

Start the task-owned desktop `safaridriver` using the host's existing workflow, and stop it after
the runner deletes its own session. Remove transferred packets after saving the small results.
Linux Playwright WebKit, actual desktop Safari, an iPhone simulator and a physical iPhone are
separate qualification targets. A C4D2 simulator result does not qualify a physical iPhone.

## Run adapter controls

Unit controls check CLI selection, typed inventory, result validation, failure propagation,
packet identity and changed bytes without native resources:

```sh
bun test packages/waffle/tests/threads-runtime-safari-runner.test.ts \
  packages/waffle/tests/page-runner/threads-runtime-suite.test.ts
```

The opt-in Chromium control runs the actual Runtime through the same typed page adapter,
then rejects changed fixture bytes. It validates the adapter, not native Safari:

```sh
THREAD_FIXTURE_DIR=/absolute/fixture THREAD_RUNTIME_BROWSER_CONTROLS=1 \
  bun test packages/waffle/tests/page-runner/threads-runtime-browser.test.ts
```

## Regression coverage

Every threaded guest imports a shared `env.memory` and `wasi.thread-spawn`. Every thread links
the same Preview 1 and `runtime_proc` imports as the main thread and shares its descriptor
table.

### Original cases on Playwright and native Safari

| Case                                    | Guest operations                                                          | Outcome                                                                              |
| --------------------------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `pair`, `repeat`, `nested`              | Rust `std::thread` spawn and join. The pair also follows a renamed cwd.   | Spawn and join preserve the expected TLS, stacks and results after a thread returns. |
| `join`                                  | `fd_write` and wait32/notify.                                             | A thread writes `c` before main returns.                                             |
| `child-exit`                            | `proc_exit` and wait64.                                                   | A thread's `proc_exit(0)` ends the process while main waits.                         |
| `kill-start`, `cpu`, `wait32`, `wait64` | A thread in its start section, a busy loop, or a native wait32 or wait64. | `SIGKILL` ends the process with status 137 and every thread's Worker stops.          |

### Additional Playwright cases

| Case                | Guest operations                                                   | Outcome                                                                                                                                       |
| ------------------- | ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `fd-read`           | `path_open`, `fd_read`, `fd_write` and `fd_fdstat_get`.            | Main and a thread read one open file through a shared cursor. A thread gets no preopen of its own.                                            |
| `fd-write`          | `fd_write` and `fd_close` from a thread.                           | A thread writes a file main opened and closes it; main's next write to that descriptor fails with `EBADF`.                                    |
| `fatal-exit`        | `fd_read` on stdin, a long wait64 and `proc_exit`.                 | One thread's `proc_exit(23)` ends the process while another reads stdin and a third waits. No call returns into guest code after the exit.    |
| `admission`         | Nested spawn, wait32 and `fd_write`.                               | Four threads fill the process's thread places, the next spawn returns `-6` (`EAGAIN`), and a spawn after one thread returns gets a fresh tid. |
| `tid-boundaries`    | Two waves of spawns.                                               | Each thread's entry receives the tid its spawn returned, and tids keep counting from 2 after places free up.                                  |
| `growth`            | `memory.grow`, wait32 and `fd_write`.                              | Main and a thread each grow the shared memory, and each image's host calls read the pages the other grew.                                     |
| `overlapping-waits` | Finite wait32 and wait64 in two threads, and `fd_write` from main. | Both waits stay parked while main writes, then each reports its own notification or timeout.                                                  |

To rerun just these cases on Linux, pass all seven selectors to the same runner:

```sh
THREAD_FIXTURE_DIR=/absolute/fixture PROCESS_SCRATCH_ROOT=/absolute/scratch \
  bun packages/waffle/tests/threads-runtime-browser-runner.ts chromium firefox webkit \
  --case fd-read --case fd-write --case fatal-exit --case admission --case tid-boundaries \
  --case growth --case overlapping-waits
```

Native Safari runs only the original nine cases. Physical device measurements are tracked
separately.
