# Round-trip dash at every syscall

Use the [fork-free differential's build dependencies](../../../../tools/wafflify-differential/README.md).
From the repository root, run

```sh
export DASH_FIXTURES=$(mktemp -d)
trap 'rm -rf -- "$DASH_FIXTURES"' EXIT
node tools/wafflify-differential.ts build "$DASH_FIXTURES" dash
cargo test --manifest-path crates/Cargo.toml -p wafflify --test dash_round_trip -- --include-ignored --nocapture
```

## References and checks

The test asks the fork-free differential to run its 48 scripts against the
same optimized `dash.wasm`. It reads each script, exit status and both byte
streams from the run without the fork pass. For the 26 rows that allow forks,
native dash built from the same archive supplies the reference.

Both Wasmtime runs must match the reference and issue the same syscall
sequence. One captures only at fork. The other must issue exactly one syscall
per fresh rewind. The test uses the W1 oracle's engine and linker with the
dash experiment's child-first scheduling.

## Why instrument after linking

The linked libc already supplies the suspend intrinsic and its static arena.
After optimization the test inserts a call to that intrinsic immediately
before each syscall. The syscall arguments have already been evaluated and
remain on the Wasm operand stack below the arena arguments. The transform
must save and restore those live values. This keeps one optimized guest for
both checks and needs no separate libc build. Libc's own suspension already
covers `fork_resume`.

## Threat model and non-goals

The fixtures and scripts are trusted. A missed or replayed syscall, a lost
rewind or a trap must fail the row. Only memory crosses the instance boundary.
Descriptors, pipe contents and child statuses stay on the host. Each pipe
writer finishes before its reader starts. The host buffers the output without
enforcing a capacity limit. The test covers shell builtins and makes no claims
about concurrent scheduling, external commands, signal delivery or runtime speed.
