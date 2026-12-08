# Build and verify tar

The producer downloads pinned `libarchive` 3.8.11 and `zlib` 1.4 archives through `tools/ci-release-download.ts`, verifies their byte lengths, SHA-256 digests, license files and `patches/wasi.patch`, and compiles both the matching native `bsdtar` oracle and the `wasm32-wasip1` guest with CMake and Ninja.

The WASI guest links against Waffle's shared `wasi-sdk` 34.0 and patched `wasi-libc` sysroot with `waffle-command-cwd.o` (shared Preview 1 command-cwd startup), and `-Wl,--max-memory=268435456`. File modes, ownership and the umask come from that shared libc, so tar carries no mode adapter of its own. All `libarchive` external dependencies other than pinned `zlib` are disabled, and `statvfs`/`statfs` `ENOSYS` stubs and interactive `termios` passphrase prompts in `wasi-libc` are disabled via CMake cache flags (keeping `tar` on `waffle-command-cwd.o` without `waffle-process.o`).

Run substantial builds and test runs through the execution host's shared heavy queue with `TAR_SCRATCH_ROOT` and `WASI_LIBC_SCRATCH_ROOT` pointed at a verified scratch volume:

```sh
node packages/tar/scripts/build-tar.ts --prepare
node packages/tar/scripts/build-tar.ts --native
node packages/tar/scripts/build-tar.ts
node packages/tar/scripts/test-native.ts
TAR_CHECK_ARTIFACTS=1 node --test packages/tar/tests/source.test.ts
bun run --cwd packages/tar typecheck
node tools/program-package.ts pack packages/tar
TAR_PACKAGE_ARCHIVE="$PWD/packages/tar/.build/waffle-os-tar-0.0.0.tgz" \
  bun test packages/tar/tests/tar-wasi.test.ts
```

`stageProgram` runs pinned Binaryen `wasm-opt` (`waffle-program-size-v2`), checks the patched preopen scanner, shared command-cwd startup (`commandCwd: "shared"`), and 256 MiB memory cap before and after optimization, strips the `name` section, and writes `dist/tar.wasm`, `dist/tar-program.json`, `dist/tar.wasm.br`, and `dist/tar.wasm.gz`. `scripts/notices.ts` writes `dist/THIRD_PARTY_NOTICES.txt` from the verified `libarchive`, `zlib`, and `wasi-libc` license texts, recording the selected `CC0-1.0` branch for `archive_blake2*`.

Every build step creates a temporary scratch directory under `TAR_SCRATCH_ROOT` and deletes it in a `finally` block.
