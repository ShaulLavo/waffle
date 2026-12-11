# Ripgrep builds

The package ships ripgrep 15.2.0 for `wasm32-wasip1`. It searches on one thread and rejects `--threads 2` with status 2. Run `bun run --cwd packages/ripgrep build` and `bun run --cwd packages/ripgrep test:wasi` to check the packaged command.

## Parallel search gate

Run `bun run --cwd packages/ripgrep test:threads:wasi` from the repository root. This builds the same pinned source for `wasm32-wasip1-threads` with the `wasi-threads` feature and stages it under `.build/threads` in this package. It leaves `dist` and `public/programs` alone.

The test runs the prepared command on the default launcher. It checks sibling thread IDs, exit status, stderr and sorted stdout lines against a native build. Sorting keeps duplicate lines while allowing parallel searches to print files in any order. Searches use `-j4`. The `--files` case uses `-j3` because its printer takes the fourth thread slot. After changing the patch, toolchain or cases, run `bun run --cwd packages/ripgrep record:threads` to refresh the recording.

Both builds use the archive and patch digests in [build-recipe.json](../build-recipe.json). The source archive, dependency notices and Wasm outputs are generated locally. Historical build and browser tests live under `provenance/bash`.
