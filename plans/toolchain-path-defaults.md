# Toolchain path defaults

Status: Approved, scheduled later.

Scratch defaults now fall back to the system temporary directory. Toolchain and cache defaults
still fall back to fixed paths under `/work/cache`, which exist on one machine only. A run
elsewhere with the variable unset fails late, with a missing-file error from deep inside a
build, instead of naming the variable to set.

## Sites

- `WASI_SDK_PATH`: `packages/waffle/scripts/build-wasi-libc.sh:7` (published),
  `packages/waffle/tooling/test-wasi-libc.ts:60`, `tools/program-build-tools.ts:160` and
  `:1045`, `tools/wasi-libc-install.ts:369`, `packages/python/scripts/test-python-build.ts:376`,
  `tools/program-name-section.test.ts:150`, `tools/program-source-archive.test.ts:2362`.
- `WASI_SDK_PATH` and `WASI_LIBC_SYSROOT_CACHE` under `/work/cache/wasm-tools`:
  `packages/waffle/tests/preview1-socket-libc.test.ts:9` and `:11`.
- `WASMTIME` and `wasm-opt`: `packages/waffle/tooling/test-wasi-libc.ts:64`, `:887`, `:897`,
  `:1045`, `:1151`, `:1304`, `:1329`.
- `SCCACHE_DIR`: `scripts/with-build-cache.sh:13`, guarded by a mount check.

## Shape

- One resolver per tool, in a shared module, read by every site: the variable, else the tool
  on `PATH` where that makes sense (`wasmtime`, `wasm-opt`), else a clear error naming the
  variable and the expected version.
- `build-wasi-libc.sh` requires `WASI_SDK_PATH` or a `clang` from a wasi-sdk on `PATH`, and
  says which.
- Tests that need a toolchain skip with a stated reason when it is absent, rather than failing
  on a missing file.
- CI already sets every variable explicitly, so CI behavior does not change.

## Verification

- With every variable unset and no toolchain installed, each entry point fails at once with
  a message naming its variable.
- `bun run test` and the CI jobs that build programs pass unchanged.
