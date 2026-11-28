# jq compatibility and WASI profile

This package runs upstream jqlang/jq 1.8.2 compiled for `wasm32-wasip1` with bundled Oniguruma 6.9.10 and decNumber. No C source files in jq or Oniguruma are patched.

## Verified coverage

- **Native oracle parity.** Every case in `tests/jq-cases.ts` is recorded against native `jq-1.8.2` (`tests/jq-oracle.json`) and checked byte-for-byte for exit status, stdout, and stderr. This includes compile errors, runtime errors, `--arg`, `--argjson`, `-e`, `-s`, `-n`, Oniguruma Unicode regexes (`scan`, `splits`, named captures), decNumber literal preservation, and datetime builtins.
- **Upstream test suites.** `scripts/test-upstream.ts` runs jq 1.8.2's own `--run-tests` suites (`onig.test`, `manonig.test`, `man.test`, `base64.test`, `uri.test`, `optional.test`, and the 532 general cases of `jq.test`) against `dist/jq.wasm`.
- **Waffle runtime and package.** `tests/jq-wasi.test.ts` runs `dist/jq.wasm` through Waffle's real Preview 1 worker with interruption instrumentation, checks lazy `onDemand` loading for `/usr/bin/jq` and `/bin/jq`, tests multi-file `-s` slurping, `-f`, `-L`, `--rawfile`, and `--slurpfile`, verifies deadline interruption, and executes from a packed `@waffle-os/jq` tarball.

## WASI profile limits

- **Bounded nesting depth (512).** Upstream jq sets `MAX_PARSING_DEPTH`, `MAX_PRINT_DEPTH`, `MAX_PATH_DEPTH`, `MAX_CMP_DEPTH`, `MAX_OBJECT_MERGE_DEPTH`, `MAX_EQUAL_DEPTH`, and `MAX_CONTAINS_DEPTH` to `10000`. On WebAssembly, depth `10000` exhausts host call stacks before those checks trigger. This build links with a 1 MiB C stack (`-Wl,-z,stack-size=1048576`) and sets all seven `MAX_*_DEPTH` macros to `512` so deeply nested inputs return jq's structured depth errors instead of trapping.
- **Memory cap and signals.** The guest links with `-Wl,--max-memory=268435456` (256 MiB) and `-D_WASI_EMULATED_SIGNAL` / `-lwasi-emulated-signal` to satisfy decNumber's `<signal.h>` reference.
- **Initial working directory.** `packages/jq` links against Waffle's shared patched `wasi-libc` sysroot with no jq-specific cwd adapter. Root-cwd (`/`) relative file and module paths work today; non-root guest `cwd` support attaches automatically once the shared K2 CRT startup lands in `wasi-libc`.
- **Documentation excluded.** Upstream `docs/` (CC-BY-3.0) is excluded with `--disable-docs`.

## Recheck

```sh
node packages/jq/tests/record-jq-oracle.ts jq
node packages/jq/scripts/test-jq.ts --native jq
node packages/jq/scripts/test-jq.ts
node packages/jq/scripts/test-upstream.ts
bun test packages/jq/tests/jq-wasi.test.ts
```

`dist/jq.sizes.json` records the raw linked Wasm, name-stripped Wasm, Brotli, and gzip sizes for the pinned upstream archive.
