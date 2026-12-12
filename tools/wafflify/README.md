# Measuring Wafflify

Use Bun 1.4.4, Node 26 and the Playwright browsers from the lockfile. Set `CORPUS` to a trusted local fixture directory and `OUT` to a fresh output directory. Run from the repository root.

```sh
(cd crates && cargo build --locked --release -p wafflify-cli --example measure)
producer=${CARGO_TARGET_DIR:-crates/target}/release/examples/measure
bun tools/wafflify-measure.ts static "$producer" "$CORPUS" "$OUT"
bun tools/wafflify-measure.ts compile node "$CORPUS" "$OUT"
bun tools/wafflify-measure.ts g4 node "$CORPUS" "$OUT"
```

Replace `node` with `chromium`, `firefox` or `webkit` to run another engine. Append a program name to any measurement command to select one program. Keep the static output for both engine commands. Use a fresh directory for each repeat to preserve the raw samples.

## Inputs and results

- `static` reads `{dash,python,bun,git}.in.wasm` with a suspend import. Both sides include interrupt checkpoints. The plain side skips the fork pass. Each JSON file records defined functions, raw and gzip-9 bytes, native fork pass wall time, whole producer wall and CPU time, and rewind bodies above WebKit's 100,000-byte cutoff.
- `compile` reports the median of five uncached synchronous `WebAssembly.Module` compilations per module. It excludes instantiation. Compare the two modules within an engine.
- `g4` measures fork-free overhead. It loads the controls and executable host fixtures pinned by SHA-256 in [corpus.ts](corpus.ts). Dash and CPython use independent `*.v0.wasm` plain and `*.v1b.wasm` checks-only builds. Python also needs `python315.zip`. The bun stand-in uses its input as V0 and skips interrupt instrumentation on every arm. Git has no fork-free workload.

Mode-test counts include outlined regions for the six functions with the most tests in loops and the named evaluators. Routing counts cover the first site-bearing block chain in the busiest emitted rewind loop. A null count means no such loop.

Each timing session warms once, rotates the three arms for 48 rounds and resamples paired rounds 10,000 times. The transform passes when its upper 95% bound against V0 is at most the same session's V1b overhead plus three percentage points. Inspect wall and Node CPU results separately. Firefox and WebKit are informational.
