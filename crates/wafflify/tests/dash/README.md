# Round-trip dash at every syscall

From the repository root on Linux, with wasi-sdk 34, a native C compiler, Node,
Python, curl and GNU build tools installed, run

```sh
export WASI_SDK_PATH=/path/to/wasi-sdk
export DASH_FIXTURES=$(mktemp -d)
trap 'rm -rf -- "$DASH_FIXTURES"' EXIT
bash crates/wafflify/tests/dash/build.sh "$DASH_FIXTURES"
cargo test --manifest-path crates/Cargo.toml -p wafflify --test dash_round_trip -- --ignored --nocapture
```

## Design and prior art

The W1 Wasmtime oracle handles programs that log values. Its driver stops at
64 captures and has no file descriptors. This test uses its engine and linker
with the W1 dash experiment's child-first scheduling and native reference.
Both binaries come from the same dash source archive. Native dash supplies an
independent answer even for pipelines, where a plain Wasm import can't return
twice. The test compares both byte streams and the exit code. A control
run of the same Wasm with captures only at fork must agree with native dash
and issue the same sequence of syscalls as the fully instrumented run.

Waffle's libc supplies the continuation fork object, its static arena and the
suspend intrinsic. Only fork calls it in the shipped object. The fixture uses
wasm-tools' Reencode to insert a suspension before each linked syscall while
the call arguments are live. The existing suspension covers fork_resume.
The interrupt pass does not yet admit the two fork gates. The fixture binds
just those imports to `test_fork` in both runs. Both builds use the same
`wafflify::process` entry point as the CLI.

## Threat model and non-goals

The fixtures and scripts are trusted. A missed or replayed syscall, a lost
rewind or a trap must fail the row. Only memory crosses the instance boundary.
Descriptors, pipe contents and child statuses stay on the host. This single
test covers builtins and bounded pipes. It makes no claims about
concurrent scheduling, external commands, signal delivery or runtime speed.
