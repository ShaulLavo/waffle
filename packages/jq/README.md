# Waffle jq

Upstream [jqlang/jq](https://github.com/jqlang/jq) 1.8.2 with bundled Oniguruma 6.9.10, compiled as a WASI Preview 1 command for Waffle. Import `jq` and pass it to Waffle's program catalog. It is optional and is not part of the base package.

The build downloads the pinned, checksum-verified upstream release tarball with zero C source patches. Generated sources and Wasm artifacts stay out of Git.

```sh
bun run --cwd packages/jq prepare:package
bun run --cwd packages/jq test:oracle
bun run --cwd packages/jq test
bun run --cwd packages/jq test:upstream
bun run --cwd packages/jq test:wasi
```

See [compatibility and WASI profile](docs/compatibility.md) and [source provenance](sources.lock.json).
