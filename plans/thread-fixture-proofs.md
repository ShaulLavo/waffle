# Thread fixture proofs

Status: Approved, ready. The Rust `threads-waffle.wasm` and C `c-threads.wasm` fixtures link the
Waffle threads sysroot's `crt1-command.o` and `waffle-command-cwd.o`, and the default launcher
runs them in every engine. These proofs are still owed on them.

## Through the linked fixtures

- The working directory seen from a spawned thread, including after the process renames it.
  `tests/thread-siblings.test.ts` checks it on the libc's own imports (`runtime_fs.chdir`,
  `getcwd` and an `AT_FDCWD` open); the fixtures should run the same sequence through libc.
- A child that inherits an attenuated preopen.
- The reserved-operand checks on the thread route's cwd and descriptor imports.

The stdout-only launch in `tests/wasi-libc.test.ts` already shows a process with no preopen
being denied.

## Exit proof of a thread killed at its start on iOS

`WorkerImage.terminate` waits up to its stop-unwind bound (1 s) for a just-posted Worker to report
its lifetime locks before ending it, since a Worker ended before it reports cannot prove its exit.
A thread killed before that report, on a slow first Worker start such as an iPhone's cold
compile, still leaves its process's shared backing in debt at its full declared maximum. Run the
`kill-start` case on the iPhone simulator, measure the time from the start post to the report,
and either show it fits the bound or wait without a bound for an image whose permit was never
granted: its Worker runs no guest code and ends by itself.
